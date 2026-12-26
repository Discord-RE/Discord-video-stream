import { EventEmitter } from "node:events";
import type {
  Client,
  DMChannel,
  GroupDMChannel,
  VoiceBasedChannel,
} from "@lng2004/discord.js-selfbot-v13";
import { Log } from "debug-level";
import { generateStreamKey, parseStreamKey } from "../utils.js";
import type { GatewayEvent, GatewayEventMap } from "./GatewayEvents.js";
import { GatewayOpCodes } from "./GatewayOpCodes.js";
import { StreamConnection } from "./voice/StreamConnection.js";
import { VoiceConnection } from "./voice/VoiceConnection.js";
import type { VoiceDisconnectInfo } from "./voice/VoiceMessageTypes.js";
import type { WebRtcConnWrapper } from "./voice/WebRtcWrapper.js";

const JOIN_TIMEOUT = 15000;
const MAX_CREDENTIAL_REFRESHES = 5;
const CREDENTIAL_REFRESH_WINDOW = 60000;

export class Streamer {
  private _voiceConnection?: VoiceConnection;
  private _client: Client;
  private _gatewayEmitter = new EventEmitter<GatewayEventMap>();
  private _logger = new Log("streamer");
  private _videoEnabled = false;
  private _credentialRefreshTimes: number[] = [];

  private _onVoiceStateUpdate?: (d: GatewayEvent.VoiceStateUpdate["d"]) => void;
  private _onVoiceServerUpdate?: (
    d: GatewayEvent.VoiceServerUpdate["d"],
  ) => void;
  private _onStreamCreate?: (d: GatewayEvent.StreamCreate["d"]) => void;
  private _onStreamServerUpdate?: (
    d: GatewayEvent.StreamServerUpdate["d"],
  ) => void;
  private _onStreamDelete?: (d: GatewayEvent.StreamDelete["d"]) => void;

  constructor(client: Client) {
    this._client = client;

    //listen for messages
    this.client.on("raw", (packet: GatewayEvent) => {
      // @ts-expect-error I don't know how to make this work with TypeScript, so whatever
      this._gatewayEmitter.emit(packet.t, packet.d);
    });

    // A fresh main Gateway session requires re-signalling our voice state to
    // receive new voice server credentials.
    this.client.on("newSession", () => {
      const conn = this._voiceConnection;
      if (!conn) return;
      this._logger.debug(
        "Main Gateway session changed, re-signaling voice state",
      );
      this.signalVoiceState(conn.guildId, conn.channelId, this._videoEnabled);
      if (conn.streamConnection) this.signalStream();
    });
  }

  public get client(): Client {
    return this._client;
  }

  public get opts() {
    return {};
  }

  public get voiceConnection(): VoiceConnection | undefined {
    return this._voiceConnection;
  }

  public sendOpcode(code: number, data: unknown): void {
    this.client.ws.broadcast({
      op: code,
      d: data,
    });
  }

  private _clearVoiceListeners(): void {
    if (this._onVoiceStateUpdate)
      this._gatewayEmitter.off("VOICE_STATE_UPDATE", this._onVoiceStateUpdate);
    if (this._onVoiceServerUpdate)
      this._gatewayEmitter.off(
        "VOICE_SERVER_UPDATE",
        this._onVoiceServerUpdate,
      );
    this._onVoiceStateUpdate = undefined;
    this._onVoiceServerUpdate = undefined;
  }

  private _clearStreamListeners(): void {
    if (this._onStreamCreate)
      this._gatewayEmitter.off("STREAM_CREATE", this._onStreamCreate);
    if (this._onStreamServerUpdate)
      this._gatewayEmitter.off(
        "STREAM_SERVER_UPDATE",
        this._onStreamServerUpdate,
      );
    if (this._onStreamDelete)
      this._gatewayEmitter.off("STREAM_DELETE", this._onStreamDelete);
    this._onStreamCreate = undefined;
    this._onStreamServerUpdate = undefined;
    this._onStreamDelete = undefined;
  }

  private _requestFreshVoiceCredentials(): void {
    const now = Date.now();
    this._credentialRefreshTimes = this._credentialRefreshTimes.filter(
      (time) => now - time < CREDENTIAL_REFRESH_WINDOW,
    );
    if (this._credentialRefreshTimes.length >= MAX_CREDENTIAL_REFRESHES) {
      this._logger.warn("Too many voice credential refreshes, leaving voice");
      this.leaveVoice();
      return;
    }
    this._credentialRefreshTimes.push(now);
    const conn = this._voiceConnection;
    if (conn)
      this.signalVoiceState(conn.guildId, conn.channelId, this._videoEnabled);
  }

  public joinVoiceChannel(
    channel: DMChannel | GroupDMChannel | VoiceBasedChannel,
  ): Promise<WebRtcConnWrapper> {
    let guildId: string | null = null;

    if (
      channel.type === "GUILD_STAGE_VOICE" ||
      channel.type === "GUILD_VOICE"
    ) {
      guildId = channel.guildId;
    }

    return this.joinVoice(guildId, channel.id);
  }

  /**
   * Joins a voice channel and returns a WebRtcConnWrapper object.
   * @param guild_id the guild id of the voice channel. If null, it will join a DM voice channel.
   * @param channel_id the channel id of the voice channel
   * @returns the WebRtcConnWrapper object
   * @throws Error if the client is not logged in or the handshake times out
   */
  public joinVoice(
    guild_id: string | null,
    channel_id: string,
  ): Promise<WebRtcConnWrapper> {
    return new Promise<WebRtcConnWrapper>((resolve, reject) => {
      if (!this.client.user) {
        reject(new Error("Client not logged in"));
        return;
      }
      const user_id = this.client.user.id;

      this._clearVoiceListeners();
      if (this._voiceConnection) {
        this._voiceConnection.removeAllListeners();
        this._voiceConnection.stop();
      }
      this._credentialRefreshTimes = [];

      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (err) {
          this._clearVoiceListeners();
          voiceConn.removeAllListeners();
          voiceConn.stop();
          if (this._voiceConnection === voiceConn)
            this._voiceConnection = undefined;
          reject(err);
        }
      };
      const timeout = setTimeout(
        () =>
          finish(
            new Error(
              "Timed out waiting for Voice State Update / Voice Server Update",
            ),
          ),
        JOIN_TIMEOUT,
      );

      const voiceConn = new VoiceConnection(
        this,
        guild_id,
        user_id,
        channel_id,
        (conn) => {
          finish();
          resolve(conn);
        },
      );
      this._voiceConnection = voiceConn;

      voiceConn.on("connectionError", (err: Error) => {
        this._logger.error("Voice connection error", err);
      });
      voiceConn.on("disconnect", (info: VoiceDisconnectInfo) => {
        if (info.shouldStop) {
          this._logger.warn("Voice disconnected, leaving voice", info);
          this.leaveVoice();
        } else if (info.needsNewCredentials) {
          this._logger.warn(
            "Voice credentials invalid, re-signaling voice state",
            info,
          );
          this._requestFreshVoiceCredentials();
        }
      });

      this._onVoiceStateUpdate = (d) => {
        if (user_id !== d.user_id) return;
        voiceConn.setSession(d.session_id);
      };
      this._onVoiceServerUpdate = (d) => {
        if (guild_id !== d.guild_id) return;

        // channel_id is not set for guild voice calls
        if (d.channel_id && channel_id !== d.channel_id) return;

        voiceConn.setTokens(d.endpoint, d.token);
      };
      this._gatewayEmitter.on("VOICE_STATE_UPDATE", this._onVoiceStateUpdate);
      this._gatewayEmitter.on("VOICE_SERVER_UPDATE", this._onVoiceServerUpdate);
      this.signalVideo(false);
    });
  }

  public createStream(): Promise<WebRtcConnWrapper> {
    return new Promise<WebRtcConnWrapper>((resolve, reject) => {
      if (!this.client.user) {
        reject(new Error("Client not logged in"));
        return;
      }
      const voiceConn = this.voiceConnection;
      if (!voiceConn) {
        reject(
          new Error("cannot start stream without first joining voice channel"),
        );
        return;
      }
      if (voiceConn.streamConnection) {
        voiceConn.streamConnection.removeAllListeners();
        voiceConn.streamConnection.stop();
        voiceConn.streamConnection = undefined;
      }
      this._clearStreamListeners();

      const {
        guildId: clientGuildId,
        channelId: clientChannelId,
        session_id,
      } = voiceConn;
      const { id: clientUserId } = this.client.user;

      if (!session_id) {
        reject(new Error("Session doesn't exist yet"));
        return;
      }

      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (err) {
          this._clearStreamListeners();
          streamConn.removeAllListeners();
          streamConn.stop();
          if (voiceConn.streamConnection === streamConn)
            voiceConn.streamConnection = undefined;
          reject(err);
        }
      };
      const timeout = setTimeout(
        () =>
          finish(
            new Error(
              "Timed out waiting for Stream Create / Stream Server Update",
            ),
          ),
        JOIN_TIMEOUT,
      );

      const streamConn = new StreamConnection(
        this,
        clientGuildId,
        clientUserId,
        clientChannelId,
        (conn) => {
          finish();
          resolve(conn);
        },
      );
      voiceConn.streamConnection = streamConn;

      const matchesStream = (streamKey: string) => {
        const { channelId, guildId, userId } = parseStreamKey(streamKey);
        return (
          clientGuildId === guildId &&
          clientChannelId === channelId &&
          clientUserId === userId
        );
      };

      streamConn.on("connectionError", (err: Error) => {
        this._logger.error("Stream connection error", err);
      });
      streamConn.on("disconnect", (info: VoiceDisconnectInfo) => {
        if (info.shouldStop) {
          this._logger.warn("Stream disconnected, stopping stream", info);
          this.stopStream();
        } else if (info.needsNewCredentials) {
          this._logger.warn(
            "Stream credentials invalid, re-signaling stream",
            info,
          );
          this.signalStream();
        }
      });

      this._onStreamCreate = (d) => {
        if (!matchesStream(d.stream_key)) return;
        streamConn.serverId = d.rtc_server_id;
        streamConn.streamKey = d.stream_key;
        streamConn.setSession(session_id);
      };
      this._onStreamServerUpdate = (d) => {
        if (!matchesStream(d.stream_key)) return;
        streamConn.setTokens(d.endpoint, d.token);
      };
      this._onStreamDelete = (d) => {
        if (!matchesStream(d.stream_key)) return;
        finish(new Error(`Stream failed: ${d.reason ?? "deleted"}`));
      };
      this._gatewayEmitter.on("STREAM_CREATE", this._onStreamCreate);
      this._gatewayEmitter.on(
        "STREAM_SERVER_UPDATE",
        this._onStreamServerUpdate,
      );
      this._gatewayEmitter.on("STREAM_DELETE", this._onStreamDelete);
      this.signalStream();
    });
  }

  public async setStreamPreview(image: Buffer): Promise<void> {
    if (!this.client.token) throw new Error("Please login :)");
    if (!this.voiceConnection?.streamConnection?.guildId) return;
    const data = `data:image/jpeg;base64,${image.toString("base64")}`;
    const { guildId } = this.voiceConnection.streamConnection;
    const server = await this.client.guilds.fetch(guildId);
    await server.members.me?.voice.postPreview(data);
  }

  public stopStream(): void {
    const stream = this.voiceConnection?.streamConnection;

    if (stream) {
      stream.removeAllListeners();
      stream.stop();
      this.voiceConnection!.streamConnection = undefined;
    }
    this._clearStreamListeners();
    this.signalStopStream();
  }

  public leaveVoice(): void {
    const conn = this._voiceConnection;
    if (conn) {
      conn.removeAllListeners();
      conn.streamConnection?.removeAllListeners();
      conn.stop();
    }
    this.signalLeaveVoice();
    this._voiceConnection = undefined;
    this._videoEnabled = false;
    this._clearVoiceListeners();
    this._clearStreamListeners();
  }

  public signalVideo(video_enabled: boolean): void {
    this._videoEnabled = video_enabled;
    if (!this.voiceConnection) return;
    this.signalVoiceState(
      this.voiceConnection.guildId,
      this.voiceConnection.channelId,
      video_enabled,
    );
  }

  private signalVoiceState(
    guild_id: string | null,
    channel_id: string,
    video_enabled: boolean,
  ): void {
    this.sendOpcode(GatewayOpCodes.VOICE_STATE_UPDATE, {
      guild_id: guild_id,
      channel_id,
      self_mute: false,
      self_deaf: true,
      self_video: video_enabled,
    });
  }

  public signalStream(): void {
    if (!this.voiceConnection) return;
    const {
      type,
      guildId: guild_id,
      channelId: channel_id,
      botId: user_id,
    } = this.voiceConnection;

    const streamKey = generateStreamKey(type, guild_id, channel_id, user_id);

    this.sendOpcode(GatewayOpCodes.STREAM_CREATE, {
      type,
      guild_id,
      channel_id,
      preferred_region: null,
    });

    this.sendOpcode(GatewayOpCodes.STREAM_SET_PAUSED, {
      stream_key: streamKey,
      paused: false,
    });
  }

  public signalStopStream(): void {
    if (!this.voiceConnection) return;
    const {
      type,
      guildId: guild_id,
      channelId: channel_id,
      botId: user_id,
    } = this.voiceConnection;

    const streamKey = generateStreamKey(type, guild_id, channel_id, user_id);
    this.sendOpcode(GatewayOpCodes.STREAM_DELETE, {
      stream_key: streamKey,
    });
  }

  public signalLeaveVoice(): void {
    this.sendOpcode(GatewayOpCodes.VOICE_STATE_UPDATE, {
      guild_id: null,
      channel_id: null,
      self_mute: true,
      self_deaf: false,
      self_video: false,
    });
  }
}
