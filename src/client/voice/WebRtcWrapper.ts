import {
  Audio,
  AV1RtpPacketizer,
  H264RtpPacketizer,
  H265RtpPacketizer,
  PacingHandler,
  PeerConnection,
  RtcpNackResponder,
  RtcpSrReporter,
  RtpPacketizationConfig,
  RtpPacketizer,
  type Track,
  Video,
  VP8RtpPacketizer,
  VP9RtpPacketizer,
} from "@lng2004/node-datachannel";
import { Codec, MediaType } from "@snazzah/davey";
import { normalizeVideoCodec, type SupportedVideoCodec } from "../../utils.js";
import {
  H264Helpers,
  H264NalUnitTypes,
  splitNalu,
  startCode3,
} from "../processing/AnnexBHelper.js";
import { rewriteSPSVUI } from "../processing/SPSVUIRewriter.js";
import type { BaseMediaConnection } from "./BaseMediaConnection.js";
import { BitrateCalculator } from "./BitrateCalculator.js";
import { CodecPayloadType } from "./CodecPayloadType.js";

export class WebRtcConnWrapper {
  private _mediaConn: BaseMediaConnection;

  private _webRtcConn?: PeerConnection;
  private _audioDef: Audio;
  private _videoDef: Video;
  private _audioTrack?: Track;
  private _videoTrack?: Track;
  private _audioPacketizer?: RtpPacketizer;
  private _videoPacketizer?: RtpPacketizer;
  private _videoPacer?: PacingHandler;
  private _videoCodec?: SupportedVideoCodec;
  private _rtxSsrcAdded = false;
  private _packetizerAudioSsrc?: number;
  private _packetizerVideoSsrc?: number;
  private _bitrateCalculator = new BitrateCalculator(250);

  constructor(mediaConn: BaseMediaConnection) {
    this._mediaConn = mediaConn;
    this._audioDef = new Audio("0", "SendRecv");
    this._videoDef = new Video("1", "SendRecv");
    this._audioDef.addOpusCodec(CodecPayloadType.opus.payload_type);
    for (const {
      name,
      payload_type,
      rtx_payload_type,
      clockRate,
    } of Object.values(CodecPayloadType).filter((el) => el.type === "video")) {
      switch (name) {
        case "H264":
          this._videoDef.addH264Codec(payload_type);
          break;
        case "H265":
          this._videoDef.addH265Codec(payload_type);
          break;
        case "VP8":
          this._videoDef.addVP8Codec(payload_type);
          break;
        case "VP9":
          this._videoDef.addVP9Codec(payload_type);
          break;
        case "AV1":
          this._videoDef.addAV1Codec(payload_type);
          break;
      }
      this._videoDef.addRTXCodec(rtx_payload_type, payload_type, clockRate);
    }
  }

  public initWebRtc() {
    this._webRtcConn?.close();
    this._webRtcConn = new PeerConnection("", {
      iceServers: ["stun:stun.l.google.com:19302"],
    });
    this._audioTrack = this._webRtcConn.addTrack(this._audioDef);
    this._videoTrack = this._webRtcConn.addTrack(this._videoDef);
    this._setMediaHandler();
    return this._webRtcConn;
  }

  private _setMediaHandler() {
    if (this._audioPacketizer)
      this._audioTrack?.setMediaHandler(this._audioPacketizer);
    if (this._videoPacketizer)
      this._videoTrack?.setMediaHandler(this._videoPacketizer);
  }

  public close() {
    this._webRtcConn?.close();
    this._webRtcConn = undefined;
    this._audioTrack = undefined;
    this._videoTrack = undefined;
  }

  /** Discard packetizers tied to an old voice session's SSRCs. */
  public reset() {
    this.close();
    this._audioPacketizer = undefined;
    this._videoPacketizer = undefined;
    this._videoPacer = undefined;
    this._videoCodec = undefined;
    this._rtxSsrcAdded = false;
    this._packetizerAudioSsrc = undefined;
    this._packetizerVideoSsrc = undefined;
  }

  public get webRtcConn() {
    return this._webRtcConn;
  }

  public get ready() {
    return this._webRtcConn?.state() === "connected";
  }

  public get mediaConnection() {
    return this._mediaConn;
  }

  public sendAudioFrame(frame: Buffer, frametime: number) {
    if (!this.ready) return;
    if (!this._audioPacketizer) return;
    const { rtpConfig } = this._audioPacketizer;
    const { clockRate } = rtpConfig;
    if (this.mediaConnection.daveReady)
      frame = this.mediaConnection.daveSession!.encryptOpus(frame);
    this._audioTrack?.sendMessageBinary(frame);
    rtpConfig.timestamp += Math.round((frametime * clockRate) / 1000);
  }

  public sendVideoFrame(frame: Buffer, frametime: number) {
    if (!this.ready) return;
    if (!this._videoPacketizer) return;
    this._videoPacer?.setBitrate(
      Math.max(1000000, this._bitrateCalculator.addSample(frame.length) * 1.25),
    );
    const { rtpConfig } = this._videoPacketizer;
    const { clockRate } = rtpConfig;
    if (this._videoCodec === "H264") {
      let spsRewritten = false;
      const nalus = splitNalu(frame).map((el) => {
        if (H264Helpers.getUnitType(el) === H264NalUnitTypes.SPS) {
          spsRewritten = true;
          return rewriteSPSVUI(el);
        }
        return el;
      });
      if (spsRewritten)
        frame = Buffer.concat(nalus.flatMap((el) => [startCode3, el]));
    }
    if (this.mediaConnection.daveReady) {
      let daveCodec = Codec.UNKNOWN;
      switch (this._videoCodec) {
        case "H264":
          daveCodec = Codec.H264;
          break;
        case "H265":
          daveCodec = Codec.H265;
          break;
        case "VP8":
          daveCodec = Codec.VP8;
          break;
        case "VP9":
          daveCodec = Codec.VP9;
          break;
        case "AV1":
          daveCodec = Codec.AV1;
          break;
      }
      frame = this.mediaConnection.daveSession!.encrypt(
        MediaType.VIDEO,
        daveCodec,
        frame,
      );
    }
    this._videoTrack?.sendMessageBinary(frame);
    rtpConfig.timestamp += Math.round((frametime * clockRate) / 1000);
  }

  public setPacketizer(videoCodec: string): void {
    if (!this.mediaConnection.webRtcParams)
      throw new Error("WebRTC connection not ready");
    const { audioSsrc, videoSsrc, rtxSsrc } = this.mediaConnection.webRtcParams;
    const codec = normalizeVideoCodec(videoCodec);
    if (
      this._audioPacketizer &&
      this._videoPacketizer &&
      this._videoCodec === codec &&
      this._packetizerAudioSsrc === audioSsrc &&
      this._packetizerVideoSsrc === videoSsrc
    ) {
      // Packetizers are already configured for this session; just reattach them
      // to the current tracks (e.g. after a WebRTC reconnect).
      this._setMediaHandler();
      return;
    }
    const rtpConfigAudio = new RtpPacketizationConfig(
      audioSsrc,
      "",
      CodecPayloadType.opus.payload_type,
      CodecPayloadType.opus.clockRate,
    );
    rtpConfigAudio.playoutDelayId = 5;
    rtpConfigAudio.playoutDelayMin = 0;
    rtpConfigAudio.playoutDelayMax = 1;
    this._audioPacketizer = new RtpPacketizer(rtpConfigAudio);
    this._audioPacketizer.addToChain(new RtcpSrReporter(rtpConfigAudio));
    this._audioPacketizer.addToChain(new RtcpNackResponder());

    this._videoCodec = codec;
    this._packetizerAudioSsrc = audioSsrc;
    this._packetizerVideoSsrc = videoSsrc;
    const rtpConfigVideo = new RtpPacketizationConfig(
      videoSsrc,
      "",
      CodecPayloadType[this._videoCodec].payload_type,
      CodecPayloadType[this._videoCodec].clockRate,
    );
    rtpConfigVideo.playoutDelayId = 5;
    rtpConfigVideo.playoutDelayMin = 0;
    rtpConfigVideo.playoutDelayMax = 10;
    if (!this._rtxSsrcAdded) {
      this._videoDef.addRtxSSRC(videoSsrc, rtxSsrc);
      this._rtxSsrcAdded = true;
    }
    switch (this._videoCodec) {
      case "H264":
        this._videoPacketizer = new H264RtpPacketizer(
          "StartSequence",
          rtpConfigVideo,
        );
        break;
      case "H265":
        this._videoPacketizer = new H265RtpPacketizer(
          "StartSequence",
          rtpConfigVideo,
        );
        break;
      case "VP8":
        this._videoPacketizer = new VP8RtpPacketizer(rtpConfigVideo);
        break;
      case "VP9":
        this._videoPacketizer = new VP9RtpPacketizer(rtpConfigVideo);
        break;
      case "AV1":
        this._videoPacketizer = new AV1RtpPacketizer("Obu", rtpConfigVideo);
        break;
      default:
        throw new Error(`Packetizer not implemented for ${this._videoCodec}`);
    }
    this._videoPacketizer.addToChain(new RtcpSrReporter(rtpConfigVideo));
    this._videoPacketizer.addToChain(new RtcpNackResponder());
    this._videoPacer = new PacingHandler(10 * 1000 * 1000, 2);
    this._videoPacketizer.addToChain(this._videoPacer);
    this._setMediaHandler();
    this._mediaConn.updateSessionCodecs(this._videoCodec);
  }
}
