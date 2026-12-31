import { randomUUID } from "node:crypto";
import EventEmitter from "node:events";
import Davey from "@snazzah/davey";
import { Log } from "debug-level";
import {
  STREAMS_SIMULCAST,
  type SupportedEncryptionModes,
  type SupportedVideoCodec,
} from "../../utils.js";
import type { Streamer } from "../Streamer.js";
import { CodecPayloadType } from "./CodecPayloadType.js";
import type {
  GatewayRequest,
  GatewayResponse,
  Message,
  CodecPayloadType as VoiceCodecPayload,
  VoiceDisconnectInfo,
} from "./VoiceMessageTypes.js";
import { VoiceOpCodes, VoiceOpCodesBinary } from "./VoiceOpCodes.js";
import { WebRtcConnWrapper } from "./WebRtcWrapper.js";

const VOICE_GATEWAY_VERSION = 9;
const MAX_HEARTBEAT_INTERVAL = 5000;
const HANDSHAKE_TIMEOUT = 15000;
const RECONNECT_BASE_DELAY = 1000;
const RECONNECT_MAX_DELAY = 30000;
const MAX_RECONNECT_ATTEMPTS = 8;

// Voice close codes that allow resuming the existing session.
// https://docs.discord.food/gateway/opcodes-and-close-codes#voice-close-event-codes
const RESUMABLE_CLOSE_CODES = new Set([1006, 4013, 4015]);
const INVALID_CREDENTIALS_CODES = new Set([4004, 4006, 4009]);
const TERMINAL_CLOSE_CODES = new Set([
  4004, 4012, 4014, 4016, 4017, 4021, 4022,
]);

type VoiceConnectionStatus = {
  hasSession: boolean;
  hasToken: boolean;
  started: boolean;
  resuming: boolean;
};

type WebRtcParameters = {
  address: string;
  port: number;
  audioSsrc: number;
  videoSsrc: number;
  rtxSsrc: number;
  supportedEncryptionModes: SupportedEncryptionModes[];
  audioCodec?: string;
  videoCodec?: string;
};

export type VideoAttributes = {
  width: number;
  height: number;
  fps: number;
};

export abstract class BaseMediaConnection extends EventEmitter {
  private interval: NodeJS.Timeout | null = null;
  private heartbeatWatchdog: NodeJS.Timeout | null = null;
  private heartbeatNonce: number | null = null;
  private heartbeatIntervalMs = 41250;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private webRtcReconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private _lastAttemptWasResume = false;
  private _needsWebRtcRestart = false;
  private _webRtcGeneration = 0;
  private _pendingSelectProtocol: {
    sdp: string;
    rtcConnectionId: string;
  } | null = null;
  private _handshakeCleanup: (() => void) | null = null;
  private _handshakeReject: ((error: Error) => void) | null = null;
  private _handshakeTimer: NodeJS.Timeout | null = null;

  public guildId: string | null = null;
  public channelId: string;
  public botId: string;
  public ws: WebSocket | null = null;
  public status: VoiceConnectionStatus;
  public server: string | null = null; // websocket url
  public token: string | null = null;
  public session_id: string | null = null;

  private _webRtcWrapper;
  private _webRtcParams: WebRtcParameters | null = null;
  private _closed = false;
  public ready: (conn: WebRtcConnWrapper) => void;

  private _streamer: Streamer;
  private _sequenceNumber = -1;
  protected _speaking = false;
  private _videoState:
    | { enabled: true; attr: VideoAttributes }
    | { enabled: false } = { enabled: false };
  private _negotiatedAudioCodec: string | undefined;
  private _negotiatedVideoCodec: string | undefined;

  private _daveSession: Davey.DaveSession | undefined;
  private _connectedUsers = new Set<string>();
  private _daveProtocolVersion = 0;
  private _davePendingTransitions = new Map<number, number>();
  private _daveDowngraded = false;
  private _pendingExternalSender: Buffer | null = null;

  private _logger = new Log("conn");
  private _loggerDave = new Log("conn:dave");
  constructor(
    streamer: Streamer,
    guildId: string | null,
    botId: string,
    channelId: string,
    callback: (conn: WebRtcConnWrapper) => void,
  ) {
    super();
    this._streamer = streamer;
    this.status = {
      hasSession: false,
      hasToken: false,
      started: false,
      resuming: false,
    };

    this.guildId = guildId;
    this.channelId = channelId;
    this.botId = botId;
    this.ready = callback;
    this._webRtcWrapper = new WebRtcConnWrapper(this);
  }

  public abstract get serverId(): string | null;

  public get type(): "guild" | "call" {
    return this.guildId ? "guild" : "call";
  }

  public get webRtcConn() {
    return this._webRtcWrapper;
  }

  public get webRtcParams() {
    return this._webRtcParams;
  }

  public get streamer() {
    return this._streamer;
  }

  public get negotiatedAudioCodec() {
    return this._negotiatedAudioCodec;
  }

  public get negotiatedVideoCodec() {
    return this._negotiatedVideoCodec;
  }

  public abstract get daveChannelId(): string;

  stop(): void {
    this._closed = true;
    this._clearTimers();
    this._failHandshake(new Error("Voice connection stopped"), true);
    const ws = this.ws;
    this.ws = null;
    this.status.started = false;
    this.status.resuming = false;
    this._closeWebRtc();
    ws?.close();
  }

  setSession(session_id: string): void {
    if (this.status.hasSession && this.session_id === session_id) return;
    const changed = this.session_id !== null && this.session_id !== session_id;
    this.session_id = session_id;
    this.status.hasSession = true;
    if (changed) this._restart("voice session changed");
    else this.start();
  }

  setTokens(server: string, token: string): void {
    const changed =
      (this.server !== null && this.server !== server) ||
      (this.token !== null && this.token !== token);
    this.server = server;
    this.token = token;
    this.status.hasToken = true;
    if (changed) this._restart("voice server credentials changed");
    else this.start();
  }

  private _restart(reason: string): void {
    if (this._closed) return;
    this._logger.debug(`Restarting voice connection: ${reason}`);
    const ws = this.ws;
    this.ws = null;
    this._clearTimers();
    this._failHandshake(
      new Error(`Voice connection restarted: ${reason}`),
      true,
    );
    this.status.started = false;
    this.status.resuming = false;
    this._resetSessionState();
    this._closeWebRtc();
    ws?.close();
    this.start();
  }

  private _resetSessionState(): void {
    this._sequenceNumber = -1;
    this._connectedUsers.clear();
    this._daveProtocolVersion = 0;
    this._davePendingTransitions.clear();
    this._daveDowngraded = false;
    this._pendingExternalSender = null;
    this._pendingSelectProtocol = null;
    this._needsWebRtcRestart = false;
    this._negotiatedAudioCodec = undefined;
    this._negotiatedVideoCodec = undefined;
    this._daveSession?.reset();
    this._daveSession = undefined;
    this._webRtcParams = null;
    this._webRtcGeneration++;
    this._webRtcWrapper.reset();
  }

  private _closeWebRtc(): void {
    this._webRtcGeneration++;
    this._webRtcWrapper.close();
  }

  private _clearHeartbeat(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    if (this.heartbeatWatchdog) {
      clearTimeout(this.heartbeatWatchdog);
      this.heartbeatWatchdog = null;
    }
    this.heartbeatNonce = null;
  }

  private _clearTimers(): void {
    this._clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.webRtcReconnectTimer) {
      clearTimeout(this.webRtcReconnectTimer);
      this.webRtcReconnectTimer = null;
    }
  }

  private _clearHandshake(): void {
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = null;
    }
    this._handshakeCleanup?.();
    this._handshakeCleanup = null;
    this._handshakeReject = null;
  }

  private _failHandshake(error: Error, silent = false): void {
    const reject = this._handshakeReject;
    this._clearHandshake();
    reject?.(error);
    if (reject && !silent) this.emit("connectionError", error);
  }

  private _getVoiceUrl(): string {
    const server = this.server ?? "";
    const base = /^wss?:\/\//.test(server) ? server : `wss://${server}/`;
    const separator = base.includes("?") ? "&" : "?";
    return `${base}${separator}v=${VOICE_GATEWAY_VERSION}`;
  }

  start(resuming = false): void {
    /*
     ** Connection can only start once both
     ** session description and tokens have been gathered
     */
    if (this._closed || this.status.started) return;
    if (!this.status.hasSession || !this.status.hasToken || !this.server)
      return;

    this.status.started = true;
    this.status.resuming = resuming;
    this._lastAttemptWasResume = resuming;
    this._clearHeartbeat();

    const ws = new WebSocket(this._getVoiceUrl());
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    ws.addEventListener("open", () => {
      if (this.ws !== ws || this._closed) return;
      this.reconnectAttempts = 0;
      if (this.status.resuming) {
        this.status.resuming = false;
        this.resume();
      } else {
        this._resetSessionState();
        this.identify();
      }
    });
    ws.addEventListener("error", (err) => {
      this._logger.error("Voice WebSocket error", err);
      if (this.ws === ws)
        this.emit(
          "connectionError",
          err instanceof Error ? err : new Error(String(err)),
        );
    });
    ws.addEventListener("close", (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.status.started = false;
      this.status.resuming = false;
      this._clearHeartbeat();
      this._failHandshake(new Error(`Voice WebSocket closed (${e.code})`));

      if (this._closed) return;

      const canResume = RESUMABLE_CLOSE_CODES.has(e.code);
      const needsNewCredentials =
        INVALID_CREDENTIALS_CODES.has(e.code) ||
        (this._lastAttemptWasResume && e.code >= 4000 && !canResume);
      const shouldStop = TERMINAL_CLOSE_CODES.has(e.code);
      const info: VoiceDisconnectInfo = {
        code: e.code,
        reason: e.reason,
        canResume,
        needsNewCredentials: needsNewCredentials || shouldStop,
        shouldStop,
      };
      this._logger.warn("Voice WebSocket closed", info);
      this.emit("disconnect", info);

      if (shouldStop || needsNewCredentials || e.code === 1000) {
        this._clearTimers();
        this._closeWebRtc();
        return;
      }

      // 4003 (not authenticated) and 4005 (already authenticated) can be
      // recovered with a fresh Identify rather than a Resume.
      if (canResume || e.code === 4000 || e.code === 4003 || e.code === 4005) {
        this.status.resuming = canResume;
        this._scheduleReconnect(canResume);
      } else {
        this._clearTimers();
        this._closeWebRtc();
      }
    });
    this.setupEvents(ws);
  }

  private _scheduleReconnect(resuming: boolean): void {
    if (this._closed || this.reconnectTimer) return;
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this._logger.error("Voice reconnection attempts exhausted");
      this._clearTimers();
      this._closeWebRtc();
      this.emit(
        "connectionError",
        new Error("Voice reconnection attempts exhausted"),
      );
      this.emit("disconnect", {
        code: 0,
        reason: "Reconnect attempts exhausted",
        canResume: false,
        needsNewCredentials: true,
        shouldStop: true,
      });
      return;
    }
    const attempt = this.reconnectAttempts++;
    const delay =
      Math.min(RECONNECT_MAX_DELAY, RECONNECT_BASE_DELAY * 2 ** attempt) +
      Math.floor(Math.random() * 250);
    this._logger.debug("Scheduling voice reconnect", {
      attempt: attempt + 1,
      delay,
      resuming,
    });
    this.emit("reconnecting", { attempt: attempt + 1, delay, resuming });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start(resuming);
    }, delay);
  }

  private _forceReconnect(reason: string): void {
    if (this._closed || !this.ws) return;
    const ws = this.ws;
    this.ws = null;
    this.status.started = false;
    this.status.resuming = false;
    this._lastAttemptWasResume = true;
    this._clearHeartbeat();
    this._failHandshake(new Error(reason));
    try {
      ws.close(4000, reason);
    } catch {}
    this._scheduleReconnect(true);
  }

  handleReady(d: Message.Ready): void {
    // we hardcoded the STREAMS_SIMULCAST, which will always be array of 1
    const stream = d.streams?.[0];
    if (!stream)
      throw new Error("Voice Ready payload did not include a video stream");
    this._webRtcParams = {
      address: d.ip,
      port: d.port,
      audioSsrc: d.ssrc,
      videoSsrc: stream.ssrc,
      rtxSsrc: stream.rtx_ssrc,
      supportedEncryptionModes: d.modes,
    };
    if (this._needsWebRtcRestart) {
      this._needsWebRtcRestart = false;
      this._startWebRtc();
    }
  }

  async handleProtocolAck(d: Message.SelectProtocolAck): Promise<void> {
    if (!("sdp" in d)) throw new Error("Only WebRTC connections are allowed");
    this._daveProtocolVersion = d.dave_protocol_version ?? 0;
    this.initDave();
    if (this._webRtcParams) {
      this._webRtcParams.audioCodec = d.audio_codec;
      this._webRtcParams.videoCodec = d.video_codec;
    }
    // Discord's SDP is absolute garbage...Generate one ourselves
    let ip = "",
      port = "",
      iceUsername = "",
      icePassword = "",
      fingerprint = "",
      candidate = "";
    const candidates: string[] = [];
    for (const line of d.sdp.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("c=")) ip = trimmed;
      else if (trimmed.startsWith("a=rtcp:"))
        port = trimmed.slice("a=rtcp:".length).split(/\s/)[0];
      else if (trimmed.startsWith("a=ice-ufrag")) iceUsername = trimmed;
      else if (trimmed.startsWith("a=ice-pwd")) icePassword = trimmed;
      else if (trimmed.startsWith("a=fingerprint")) fingerprint = trimmed;
      else if (trimmed.startsWith("a=candidate")) candidates.push(trimmed);
    }
    // Prefer an IPv4 UDP candidate over a possible IPv6/TCP candidate.
    candidate =
      candidates.find(
        (line) =>
          /\sUDP\s/.test(line) && /\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(line),
      ) ??
      candidates[0] ??
      "";

    const sdpFields = {
      ip,
      port,
      iceUsername,
      icePassword,
      fingerprint,
      candidate,
    };
    for (const [name, value] of Object.entries(sdpFields)) {
      if (!value)
        throw new Error(`Missing ${name} in voice Server Description`);
    }

    const audioPayloadType = CodecPayloadType.opus.payload_type;
    const audioSection = `
m=audio ${port} UDP/TLS/RTP/SAVPF ${audioPayloadType}
${ip}
a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level
a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01
a=setup:passive
a=mid:0
a=maxptime:60
a=inactive
${iceUsername}
${icePassword}
${fingerprint}
${candidate}
a=rtcp-mux
a=rtpmap:${audioPayloadType} opus/48000/2
a=fmtp:${audioPayloadType} minptime=10;useinbandfec=1;usedtx=1
a=rtcp-fb:${audioPayloadType} transport-cc
a=rtcp-fb:${audioPayloadType} nack
a=ice-lite
`.trim();
    const videoPayloads = Object.values(CodecPayloadType).filter(
      (el) => el.type === "video",
    );
    const videoPayloadTypes = videoPayloads.flatMap((el) => [
      el.payload_type,
      el.rtx_payload_type,
    ]);
    const videoSection = `
m=video ${port} UDP/TLS/RTP/SAVPF ${videoPayloadTypes.join(" ")}
${ip}
a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time
a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01
a=extmap:14 urn:ietf:params:rtp-hdrext:toffset
a=extmap:13 urn:3gpp:video-orientation
a=extmap:5 http://www.webrtc.org/experiments/rtp-hdrext/playout-delay
a=setup:passive
a=mid:1
a=inactive
${iceUsername}
${icePassword}
${fingerprint}
${candidate}
a=rtcp-mux
a=ice-lite
`.trim();
    const videoRtpMap = videoPayloads
      .flatMap((el) => [
        `a=rtpmap:${el.payload_type} ${el.name}/90000`,
        `a=rtpmap:${el.rtx_payload_type} rtx/90000`,
        `a=fmtp:${el.rtx_payload_type} apt=${el.payload_type}`,
        `a=rtcp-fb:${el.payload_type} ccm fir`,
        `a=rtcp-fb:${el.payload_type} nack`,
        `a=rtcp-fb:${el.payload_type} nack pli`,
        `a=rtcp-fb:${el.payload_type} goog-remb`,
        `a=rtcp-fb:${el.payload_type} transport-cc`,
      ])
      .join("\n");
    const webRtcConn = this._webRtcWrapper.webRtcConn;
    if (!webRtcConn)
      throw new Error(
        "WebRTC connection not initialized when handling Session Description",
      );
    webRtcConn.setRemoteDescription(
      [audioSection, videoSection, videoRtpMap].join("\n"),
      "answer",
    );
    this.emit("select_protocol_ack");
  }

  private _applyExternalSender(data: Buffer): void {
    if (!this._daveSession) {
      // MLS External Sender Package may arrive before Session Description.
      this._pendingExternalSender = data;
      return;
    }
    try {
      this._daveSession.setExternalSender(data);
      this._pendingExternalSender = null;
      this._loggerDave.debug("Set MLS external sender");
    } catch (e) {
      this._loggerDave.error("Failed to set MLS external sender", e);
    }
  }

  initDave() {
    if (this._daveProtocolVersion) {
      if (this._daveSession) {
        this._daveSession.reinit(
          this._daveProtocolVersion,
          this.botId,
          this.daveChannelId,
        );
        this._loggerDave.debug(`Reinitialized DAVE`, {
          user_id: this.botId,
          channel_id: this.daveChannelId,
        });
      } else {
        this._daveSession = new Davey.DAVESession(
          this._daveProtocolVersion,
          this.botId,
          this.daveChannelId,
        );
        this._loggerDave.debug(`Initialized DAVE`, {
          user_id: this.botId,
          channel_id: this.daveChannelId,
        });
      }
      if (this._pendingExternalSender)
        this._applyExternalSender(this._pendingExternalSender);
      this.sendOpcodeBinary(
        VoiceOpCodesBinary.MLS_KEY_PACKAGE,
        this._daveSession.getSerializedKeyPackage(),
      );
    } else if (this._daveSession) {
      this._daveSession.reset();
      this._daveSession.setPassthroughMode(true, 10);
    }
  }

  processInvalidCommit(transitionId: number) {
    this._loggerDave.debug("Invalid commit received, reinitializing DAVE", {
      transitionId,
    });
    this.sendOpcode(VoiceOpCodes.MLS_INVALID_COMMIT_WELCOME, {
      transition_id: transitionId,
    });
    this.initDave();
  }

  executePendingTransition(transitionId: number) {
    const newVersion = this._davePendingTransitions.get(transitionId);
    if (newVersion === undefined) {
      this._loggerDave.error("Unrecognized transition ID", { transitionId });
      return;
    }
    const oldVersion = this._daveProtocolVersion;
    this._daveProtocolVersion = newVersion;

    if (oldVersion !== newVersion && newVersion === 0) {
      // Downgraded
      this._daveDowngraded = true;
      this._loggerDave.debug("Downgraded to non-E2E voice call");
    } else if (transitionId > 0 && this._daveDowngraded && newVersion > 0) {
      this._daveDowngraded = false;
      this._loggerDave.debug("Upgraded to E2E voice call");
    }

    if (oldVersion !== newVersion) {
      // Reinitialize DAVE so media encryption matches the executed protocol version.
      this.initDave();
      if (newVersion > 0 && this._daveDowngraded)
        this._daveSession?.setPassthroughMode(true, 10);
    }

    this._davePendingTransitions.delete(transitionId);
    this._loggerDave.debug(`Pending transition ID ${transitionId} executed`, {
      transitionId,
    });
  }

  setupEvents(ws: WebSocket | null = this.ws): void {
    if (!ws) return;
    ws.addEventListener("message", async (e) => {
      if (this.ws !== ws || this._closed) return;
      try {
        if (e.data instanceof ArrayBuffer) {
          this.handleBinaryMessages(Buffer.from(e.data));
          return;
        }
        const payload = JSON.parse(e.data as string) as {
          op: number;
          d: unknown;
          seq?: number;
        };
        if (typeof payload.seq === "number") this._sequenceNumber = payload.seq;
        if (payload.op >= 4000) {
          this._logger.error(`Voice gateway error`, payload);
          this.emit(
            "connectionError",
            new Error(
              `Voice gateway error ${payload.op}: ${JSON.stringify(payload.d)}`,
            ),
          );
          return;
        }
        this.handleGatewayMessage(payload as GatewayResponse);
      } catch (err) {
        this._logger.error("Failed to handle voice gateway message", err);
        this.emit(
          "connectionError",
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    });
  }

  private _emitHandshakeError(err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    this._logger.error("Voice gateway handling error", error);
    this.emit("connectionError", error);
  }

  private handleGatewayMessage({ op, d }: GatewayResponse): void {
    if (op === VoiceOpCodes.READY) {
      try {
        this.handleReady(d);
      } catch (err) {
        this._emitHandshakeError(err);
        return;
      }
      this._reannounceMediaState();
      this.setProtocols()
        .then(() => {
          this.emit("ready", this._webRtcWrapper);
          this.ready(this._webRtcWrapper);
        })
        .catch((err) => this._emitHandshakeError(err));
    } else if (op === VoiceOpCodes.HELLO) {
      this.setupHeartbeat(d.heartbeat_interval);
    } else if (op === VoiceOpCodes.HEARTBEAT) {
      // The gateway can request an immediate heartbeat outside the normal interval.
      this._sendHeartbeat();
    } else if (op === VoiceOpCodes.HEARTBEAT_ACK) {
      this._handleHeartbeatAck(d);
    } else if (op === VoiceOpCodes.SELECT_PROTOCOL_ACK) {
      this.handleProtocolAck(d).catch((err) => this._emitHandshakeError(err));
    } else if (op === VoiceOpCodes.RESUMED) {
      this.status.started = true;
      this.status.resuming = false;
      this._reannounceMediaState();
      this._flushPendingSelectProtocol();
      if (this._needsWebRtcRestart) {
        this._needsWebRtcRestart = false;
        this._startWebRtc();
      }
      this.emit("ready", this._webRtcWrapper);
    } else if (op === VoiceOpCodes.SESSION_UPDATE) {
      if (d.audio_codec) this._negotiatedAudioCodec = d.audio_codec;
      if (d.video_codec) this._negotiatedVideoCodec = d.video_codec;
      this._logger.debug("Session updated", d);
    } else if (op === VoiceOpCodes.CLIENTS_CONNECT) {
      d.user_ids.forEach((id) => {
        this._connectedUsers.add(id);
      });
    } else if (op === VoiceOpCodes.CLIENT_DISCONNECT) {
      this._connectedUsers.delete(d.user_id);
    } else if (op === VoiceOpCodes.DAVE_PREPARE_TRANSITION) {
      this._loggerDave.debug("Preparing for DAVE transition", d);
      this._davePendingTransitions.set(d.transition_id, d.protocol_version);
      if (d.transition_id === 0) {
        this.executePendingTransition(d.transition_id);
      } else {
        if (d.protocol_version === 0)
          this._daveSession?.setPassthroughMode(true, 120);
        this.sendOpcode(VoiceOpCodes.DAVE_TRANSITION_READY, {
          transition_id: d.transition_id,
        });
      }
    } else if (op === VoiceOpCodes.DAVE_EXECUTE_TRANSITION) {
      this.executePendingTransition(d.transition_id);
    } else if (op === VoiceOpCodes.DAVE_PREPARE_EPOCH) {
      this._loggerDave.debug("Preparing for DAVE epoch", d);
      if (d.epoch === 1) {
        this._daveProtocolVersion = d.protocol_version;
        this.initDave();
      } else if (
        d.protocol_version &&
        d.protocol_version !== this._daveProtocolVersion
      ) {
        // epoch > 1 signals an upcoming protocol version change; the MLS
        // commit/welcome events carry the group transition itself.
        this._daveProtocolVersion = d.protocol_version;
      }
    }
  }

  handleBinaryMessages(msg: Buffer) {
    if (msg.length < 3) return;
    this._sequenceNumber = msg.readUint16BE(0);
    const op = msg.readUint8(2);
    this._logger.trace(`Handling binary message with op ${op}`, { op });
    try {
      switch (op) {
        case VoiceOpCodesBinary.MLS_EXTERNAL_SENDER: {
          this._applyExternalSender(msg.subarray(3));
          break;
        }
        case VoiceOpCodesBinary.MLS_PROPOSALS: {
          if (msg.length < 4 || !this._daveSession) {
            this._loggerDave.warn(
              "Ignoring MLS proposals without an active DAVE session",
            );
            break;
          }
          const optype = msg.readUint8(3);
          const { commit, welcome } = this._daveSession.processProposals(
            optype,
            msg.subarray(4),
            [...this._connectedUsers],
          );
          if (commit) {
            this.sendOpcodeBinary(
              VoiceOpCodesBinary.MLS_COMMIT_WELCOME,
              welcome ? Buffer.concat([commit, welcome]) : commit,
            );
          }
          this._loggerDave.debug("Processed MLS proposal");
          break;
        }
        case VoiceOpCodesBinary.MLS_ANNOUNCE_COMMIT_TRANSITION: {
          if (msg.length < 5) break;
          const transitionId = msg.readUInt16BE(3);
          try {
            this._daveSession?.processCommit(msg.subarray(5));
            if (transitionId) {
              this._davePendingTransitions.set(
                transitionId,
                this._daveProtocolVersion,
              );
              this.sendOpcode(VoiceOpCodes.DAVE_TRANSITION_READY, {
                transition_id: transitionId,
              });
            }
            this._loggerDave.debug("MLS commit processed", { transitionId });
          } catch (e) {
            this._loggerDave.debug("MLS commit errored", e);
            this.processInvalidCommit(transitionId);
          }
          break;
        }
        case VoiceOpCodesBinary.MLS_WELCOME: {
          if (msg.length < 5) break;
          const transitionId = msg.readUInt16BE(3);
          try {
            this._daveSession?.processWelcome(msg.subarray(5));
            if (transitionId) {
              this._davePendingTransitions.set(
                transitionId,
                this._daveProtocolVersion,
              );
              this.sendOpcode(VoiceOpCodes.DAVE_TRANSITION_READY, {
                transition_id: transitionId,
              });
            }
            this._loggerDave.debug("MLS welcome processed", { transitionId });
          } catch (e) {
            this._loggerDave.debug("MLS welcome errored", e);
            this.processInvalidCommit(transitionId);
          }
          break;
        }
      }
    } catch (e) {
      this._loggerDave.error("Failed to handle binary MLS message", { op, e });
    }
  }

  public get daveReady() {
    return this._daveProtocolVersion && this._daveSession?.ready;
  }

  public get daveSession() {
    return this._daveSession;
  }

  setupHeartbeat(interval: number): void {
    this._clearHeartbeat();
    if (!Number.isFinite(interval) || interval <= 0) return;
    // The docs give heartbeat_interval as a minimum; heartbeat faster to
    // detect dead connections before the gateway's session timeout.
    this.heartbeatIntervalMs = Math.min(interval, MAX_HEARTBEAT_INTERVAL);
    this.interval = setInterval(
      () => this._sendHeartbeat(),
      this.heartbeatIntervalMs,
    );
  }

  private _sendHeartbeat(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    // Keep at most one unacknowledged heartbeat in flight so a missing ACK is
    // detected instead of being masked by subsequent heartbeat sends.
    if (this.heartbeatNonce !== null) return;
    const t = Date.now();
    this.heartbeatNonce = t;
    try {
      this.sendOpcode(VoiceOpCodes.HEARTBEAT, {
        t,
        seq_ack: this._sequenceNumber,
      });
    } catch {
      this._forceReconnect("Failed to send voice heartbeat");
      return;
    }
    this.heartbeatWatchdog = setTimeout(
      () => {
        if (this.heartbeatNonce === t) {
          this._logger.warn("Voice heartbeat ACK timed out, reconnecting");
          this._forceReconnect("Voice heartbeat ACK timed out");
        }
      },
      Math.max(this.heartbeatIntervalMs * 2, 3000),
    );
  }

  private _handleHeartbeatAck(d: Message.HeartbeatAck): void {
    if (!d || typeof d.t !== "number" || d.t !== this.heartbeatNonce) return;
    this.heartbeatNonce = null;
    if (this.heartbeatWatchdog) {
      clearTimeout(this.heartbeatWatchdog);
      this.heartbeatWatchdog = null;
    }
  }

  sendOpcode<T extends GatewayRequest>(code: T["op"], data: T["d"]): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        op: code,
        d: data,
      }),
    );
  }
  sendOpcodeBinary(code: VoiceOpCodesBinary, data: Buffer) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const buf = Buffer.allocUnsafe(data.length + 1);
    buf.writeUInt8(code);
    data.copy(buf, 1);
    this.ws.send(buf);
  }

  /*
   ** identifies with media server with credentials
   */
  identify(): void {
    if (!this.serverId) throw new Error("Server ID is null or empty");
    if (!this.channelId) throw new Error("Channel ID is null or empty");
    if (!this.session_id) throw new Error("Session ID is null or empty");
    if (!this.token) throw new Error("Token is null or empty");
    this.sendOpcode(VoiceOpCodes.IDENTIFY, {
      server_id: this.serverId,
      channel_id: this.channelId,
      user_id: this.botId,
      session_id: this.session_id,
      token: this.token,
      video: true,
      streams: STREAMS_SIMULCAST,
      max_dave_protocol_version: Davey.DAVE_PROTOCOL_VERSION ?? 0,
    });
  }

  resume(): void {
    if (!this.serverId) throw new Error("Server ID is null or empty");
    if (!this.channelId) throw new Error("Channel ID is null or empty");
    if (!this.session_id) throw new Error("Session ID is null or empty");
    if (!this.token) throw new Error("Token is null or empty");
    this.sendOpcode(VoiceOpCodes.RESUME, {
      server_id: this.serverId,
      channel_id: this.channelId,
      session_id: this.session_id,
      token: this.token,
      seq_ack: this._sequenceNumber,
    });
  }

  private _getCodecs(): VoiceCodecPayload[] {
    // clockRate is used internally by the packetizer, not part of the voice
    // gateway codec schema.
    return Object.values(CodecPayloadType).map(
      ({ clockRate: _, ...codec }) => codec as VoiceCodecPayload,
    );
  }

  /**
   * Advertise the codecs we can actually encode via Opcode 14 Session Update.
   * Called once the local encoder's video codec is known.
   */
  public updateSessionCodecs(videoCodec: SupportedVideoCodec): void {
    const codecs = this._getCodecs().map((codec) =>
      codec.type === "video"
        ? { ...codec, encode: codec.name === videoCodec, decode: true }
        : codec,
    );
    this.sendOpcode(VoiceOpCodes.SESSION_UPDATE, { codecs });
  }

  private _sendSelectProtocol(sdp: string, rtcConnectionId: string): void {
    this.sendOpcode(VoiceOpCodes.SELECT_PROTOCOL, {
      protocol: "webrtc",
      codecs: this._getCodecs(),
      data: sdp,
      sdp,
      rtc_connection_id: rtcConnectionId,
    });
  }

  private _flushPendingSelectProtocol(): void {
    const pending = this._pendingSelectProtocol;
    if (!pending) return;
    this._pendingSelectProtocol = null;
    this._sendSelectProtocol(pending.sdp, pending.rtcConnectionId);
  }

  private _startWebRtc(): void {
    const generation = ++this._webRtcGeneration;
    const webRtcConn = this._webRtcWrapper.initWebRtc();
    const rtcConnectionId = randomUUID();
    webRtcConn.onStateChange((state) => {
      if (this._closed || generation !== this._webRtcGeneration) return;
      if (
        state === "closed" ||
        state === "disconnected" ||
        state === "failed"
      ) {
        this._scheduleWebRtcReconnect(state);
      }
    });
    webRtcConn.onLocalDescription((sdp) => {
      if (this._closed || generation !== this._webRtcGeneration) return;
      if (this.ws?.readyState !== WebSocket.OPEN) {
        // Voice WS is down; send Select Protocol once the session resumes.
        this._pendingSelectProtocol = { sdp, rtcConnectionId };
        this._needsWebRtcRestart = false;
        return;
      }
      this._sendSelectProtocol(sdp, rtcConnectionId);
    });
    webRtcConn.setLocalDescription();
  }

  private _scheduleWebRtcReconnect(state: string): void {
    if (
      this._closed ||
      !this.ws ||
      this.ws.readyState !== WebSocket.OPEN ||
      this.webRtcReconnectTimer
    )
      return;
    this._logger.warn(`WebRTC connection ${state}, renegotiating`);
    if (state === "failed") this.sendOpcode(VoiceOpCodes.NO_ROUTE, {});
    this.webRtcReconnectTimer = setTimeout(() => {
      this.webRtcReconnectTimer = null;
      if (this._closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this._needsWebRtcRestart = true;
        return;
      }
      this._startWebRtc();
    }, 1000);
  }

  private _reannounceMediaState(): void {
    if (!this._webRtcParams) return;
    // Discord requires at least one Speaking/Video payload before sending media.
    this.setSpeaking(this._speaking);
    if (this._videoState.enabled)
      this.setVideoAttributes(true, this._videoState.attr);
    else this.setVideoAttributes(false);
  }

  /*
   ** Sets protocols and ip data used for video and audio.
   ** Uses opus for audio and the negotiated video codec for video.
   */
  public async setProtocols(): Promise<WebRtcConnWrapper> {
    if (!this._webRtcParams) throw new Error("WebRTC parameters not set");
    this._failHandshake(new Error("Voice handshake superseded"), true);
    return new Promise<WebRtcConnWrapper>((resolve, reject) => {
      const onAck = () => {
        this._clearHandshake();
        resolve(this._webRtcWrapper);
      };
      this._handshakeReject = reject;
      this._handshakeCleanup = () => this.off("select_protocol_ack", onAck);
      this._handshakeTimer = setTimeout(() => {
        this._failHandshake(
          new Error("Timed out waiting for Select Protocol acknowledgement"),
        );
      }, HANDSHAKE_TIMEOUT);
      this.once("select_protocol_ack", onAck);
      try {
        this._startWebRtc();
      } catch (err) {
        this._failHandshake(
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    });
  }

  /*
   * Sets video attributes (width, height, frame rate).
   * enabled -> video on or off
   * attr -> video attributes
   * video and rtx sources are set to ssrc + 1 and ssrc + 2
   */
  public setVideoAttributes(enabled: false): void;
  public setVideoAttributes(enabled: true, attr: VideoAttributes): void;
  public setVideoAttributes(enabled: boolean, attr?: VideoAttributes): void {
    if (!this._webRtcParams) throw new Error("WebRTC parameters not set");
    if (enabled && !attr) throw new Error("Need to specify video attributes");
    this._videoState = enabled
      ? { enabled: true, attr: attr as VideoAttributes }
      : { enabled: false };
    const { audioSsrc, videoSsrc, rtxSsrc } = this._webRtcParams;
    if (!enabled) {
      this.sendOpcode(VoiceOpCodes.VIDEO, {
        audio_ssrc: audioSsrc,
        video_ssrc: 0,
        rtx_ssrc: 0,
        streams: [],
      });
    } else {
      const videoAttr = attr as VideoAttributes;
      this.sendOpcode(VoiceOpCodes.VIDEO, {
        audio_ssrc: audioSsrc,
        video_ssrc: videoSsrc,
        rtx_ssrc: rtxSsrc,
        streams: [
          {
            type: "video",
            rid: "100",
            ssrc: videoSsrc,
            active: true,
            quality: 100,
            rtx_ssrc: rtxSsrc,
            // hardcode the max bitrate because we don't really know anyway
            max_bitrate: 10000 * 1000,
            max_framerate: videoAttr.fps,
            max_resolution: {
              type: "fixed",
              width: videoAttr.width,
              height: videoAttr.height,
            },
          },
        ],
      });
    }
  }

  /*
   ** Set speaking status
   ** speaking -> speaking status on or off
   */
  public setSpeaking(speaking: boolean): void {
    if (!this._webRtcParams) throw new Error("WebRTC connection not ready");
    this._speaking = speaking;
    this.sendOpcode(VoiceOpCodes.SPEAKING, {
      delay: 0,
      speaking: speaking ? 1 : 0,
      ssrc: this._webRtcParams.audioSsrc,
    });
  }
}
