import { CallState } from './controller.svelte';
import type { AudioSettings, CallController } from './controller.svelte';
import type { AudioProfile } from '../data/types';
import type { ClientMsg, ServerMsg, DataMsg, TrackInfo, TrackKind, ParticipantInfo } from '../proto';
import { configureSdp, configureVideoSdp, cameraConstraints, videoEncodings, qualityLabel, ReconnectPolicy, screenConstraints, gatheredDescription, iceRenewalDelay, type Admission } from './media';
import { Microphone } from './microphone';
import { BackgroundBlur, supportsBackgroundBlur } from './background-blur';
import { errorMessage } from '../data/errors';

type AudioRoute = {
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  pan: StereoPannerNode;
  sink: HTMLAudioElement;
};

/** RxFerrix supplies admission; only the SFU owns durable participant state. */
export class BrowserCallController extends CallState implements CallController {
  private pc?: RTCPeerConnection;
  private socket?: WebSocket;
  private channel?: RTCDataChannel;
  private microphone?: Microphone;
  private display?: MediaStream;
  private shareRequest = 0;
  private pendingDisplay?: MediaStream;
  private webcam?: MediaStream;
  private cameraSource?: MediaStream;
  private cameraBlur?: BackgroundBlur;
  private cameraBlurStartup?: AbortController;
  override backgroundBlurSupported = supportsBackgroundBlur();
  private context?: AudioContext;
  private output?: HTMLAudioElement;
  private destination?: MediaStreamAudioDestinationNode;
  private sources = new Map<string, AudioRoute>();
  private tracks = new Map<string, TrackInfo>();
  private received = new Map<string, MediaStreamTrack>();
  private published = new Map<RTCRtpTransceiver, TrackKind>();
  private participants = new Map<string, ParticipantInfo>();
  private self = '';
  private generation = 0;
  private retry = new ReconnectPolicy();
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  private renewalTimer?: ReturnType<typeof setTimeout>;
  private statsTimer?: ReturnType<typeof setInterval>;
  private profile: AudioProfile = 'voice';
  private queue: Promise<void> = Promise.resolve();
  private localQueue: Promise<void> = Promise.resolve();
  private previousPackets = { received: 0, lost: 0 };
  private manualVolume: Record<string, number> = {};
  private spatialMix: Record<string, { volume: number; pan: number }> = {};
  constructor(
    private admit: (room: string) => Promise<Admission>,
    private describe: (room: string) => Promise<{ audioProfile: AudioProfile }>,
    private identity: () => string,
  ) {
    super(
      async () => {},
      () => {},
      false,
    );
    this.userId = '';
    this.screenMid = '';
    try {
      const saved = JSON.parse(localStorage.getItem('pingo-audio') ?? 'null');
      if (saved) this.audio = saved;
    } catch {
      /* use defaults */
    }
    try {
      this.backgroundBlur =
        this.backgroundBlurSupported && localStorage.getItem('pingo-background-blur') === 'true';
    } catch {}
  }

  override async join(room: string, name: string) {
    this.leave();
    this.userId = this.identity();
    this.room = room;
    this.roomName = name;
    this.startedAt = Date.now();
    this.connection = 'connecting';
    this.error = '';
    this.muted = false;
    this.deafened = false;
    const generation = ++this.generation;
    try {
      await this.connect(room, generation);
    } catch (error) {
      if (generation === this.generation) {
        this.cleanup();
        this.room = null;
        this.connection = 'failed';
        this.error = errorMessage(error);
      }
      throw error;
    }
  }
  private async connect(room: string, generation: number) {
    const [admission, details] = await Promise.all([this.admit(room), this.describe(room)]);
    if (generation !== this.generation) throw new Error('Call was cancelled.');
    this.profile = details.audioProfile;
    this.context = new AudioContext();
    await this.context.resume();
    this.destination = this.context.createMediaStreamDestination();
    this.output = new Audio();
    this.output.autoplay = true;
    this.output.srcObject = this.destination.stream;
    await this.selectSpeaker();
    const microphone = await Microphone.open({
      ...this.audio,
      studio: this.profile === 'studio' || this.audio.studio,
    });
    if (generation !== this.generation) {
      microphone.stop();
      throw new Error('Call was cancelled.');
    }
    this.microphone = microphone;
    this.noiseEngine = microphone.engine;
    const pc = (this.pc = new RTCPeerConnection({
      bundlePolicy: 'max-bundle',
      iceServers: admission.iceServers ?? [],
      iceTransportPolicy: localStorage.getItem('pingo-relay-only') === 'true' ? 'relay' : 'all',
    }));
    if (this.display?.getVideoTracks().some(t => t.readyState === 'live')) await this.addVideo(this.display, 'screen');
    if (this.webcam?.getVideoTracks().some(t => t.readyState === 'live')) await this.addVideo(this.webcam, 'camera');
    const renewIn = iceRenewalDelay(admission.iceExpiresAt);
    if (renewIn !== null) this.renewalTimer = setTimeout(() => this.reconnect(generation), renewIn);
    microphone.enabled = !this.muted;
    this.published.set(
      pc.addTransceiver(microphone.track, { direction: 'sendonly', streams: [microphone.stream] }),
      'audio',
    );
    this.channel = pc.createDataChannel('pingo');
    this.channel.onmessage = (event) => {
      try {
        this.receive(JSON.parse(event.data) as DataMsg);
      } catch {
        /* malformed ephemeral packet */
      }
    };
    pc.ontrack = (event) => {
      const mid = event.transceiver.mid;
      if (mid === null) return;
      this.received.set(mid, event.track);
      this.attach(mid);
      event.track.onended = () => this.detach(mid);
    };
    pc.onconnectionstatechange = () => {
      if (generation !== this.generation) return;
      if (pc.connectionState === 'connected') {
        this.connection = 'connected';
        this.error = '';
        this.retry.connected();
        clearTimeout(this.disconnectTimer);
        void this.output?.play().catch(() => {
          this.error = 'Your browser paused call audio. Click the call to resume it.';
        });
      } else if (pc.connectionState === 'failed') this.reconnect(generation);
      else if (pc.connectionState === 'disconnected') {
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = setTimeout(() => this.reconnect(generation), 4000);
      }
    };
    const url = new URL(admission.url, location.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = (this.socket = new WebSocket(url));
    await new Promise<void>((resolve, reject) => {
      let admitted = false;
      const timeout = setTimeout(() => reject(new Error('The call server did not answer.')), 12_000);
      const fail = (error: unknown) => {
        clearTimeout(timeout);
        reject(error);
      };
      socket.onopen = () => this.signal({ type: 'join', token: admission.token });
      socket.onerror = () => fail(new Error('Could not reach the call server.'));
      socket.onclose = () => {
        fail(new Error('The call connection closed.'));
        if (admitted) this.reconnect(generation);
      };
      socket.onmessage = (event) => {
        this.queue = this.queue
          .then(async () => {
            if (generation !== this.generation) return;
            const msg = JSON.parse(event.data) as ServerMsg;
            if (msg.type === 'joined') {
              this.self = msg.participantId;
              this.participants = new Map(msg.participants.map((p) => [p.participantId, p]));
              admitted = true;
              clearTimeout(timeout);
              resolve();
            } else await this.handle(msg, pc);
          })
          .catch((error) => {
            this.error = errorMessage(error);
            fail(error);
            if (admitted) this.reconnect(generation);
          });
      };
    });
    if (generation !== this.generation) throw new Error('Call was cancelled.');
    await this.offer();
    this.state();
    this.statsTimer = setInterval(() => {
      this.signal({ type: 'ping' });
      void this.sampleStats(pc).catch(() => {});
    }, 2000);
  }
  private signal(msg: ClientMsg) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(msg));
  }
  private async handle(msg: ServerMsg, pc: RTCPeerConnection) {
    switch (msg.type) {
      case 'offer':
        // The SFU rolls back its own colliding offer. Our outstanding offer wins.
        if (pc.signalingState === 'have-local-offer') return;
        await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
        await pc.setLocalDescription({
          type: 'answer',
          sdp: configureSdp((await pc.createAnswer()).sdp!, this.audio.studio ? 'studio' : this.profile),
        });
        this.signal({ type: 'answer', sdp: await this.description(pc) });
        break;
      case 'answer':
        if (pc.signalingState === 'have-local-offer')
          await pc.setRemoteDescription({
            type: 'answer',
            sdp: configureSdp(msg.sdp, this.audio.studio ? 'studio' : this.profile),
          });
        break;
      case 'participantJoined':
      case 'participantUpdated':
        this.participants.set(msg.participant.participantId, msg.participant);
        if (msg.participant.muted) this.levels[msg.participant.user] = 0;
        break;
      case 'participantLeft': {
        const user = this.participants.get(msg.participantId)?.user;
        if (user) {
          delete this.levels[user];
          this.raised = this.raised.filter((u) => u !== user);
        }
        this.participants.delete(msg.participantId);
        for (const [mid, track] of this.tracks)
          if (track.participantId === msg.participantId) this.detach(mid);
        break;
      }
      case 'trackPublished':
        this.tracks.set(msg.track.mid, msg.track);
        this.attach(msg.track.mid);
        break;
      case 'trackUnpublished':
        this.detach(msg.mid);
        this.tracks.delete(msg.mid);
        break;
      case 'error':
        throw new Error(msg.message);
    }
  }
  private async offer() {
    const generation = this.generation;
    const pc = this.pc;
    if (!pc || pc.signalingState === 'closed') return;
    // Local controls serialize offers and wait for an outstanding answer/server exchange.
    if (pc.signalingState !== 'stable')
      await new Promise<void>((resolve, reject) => {
        const check = () => {
          if (pc.signalingState === 'stable') {
            cleanup();
            resolve();
          } else if (pc.signalingState === 'closed') {
            cleanup();
            reject(new Error('Call closed.'));
          }
        };
        const timeout = setTimeout(() => {
          cleanup();
          reject(new Error('Call negotiation timed out.'));
        }, 12_000);
        const cleanup = () => {
          clearTimeout(timeout);
          pc.removeEventListener('signalingstatechange', check);
        };
        pc.addEventListener('signalingstatechange', check);
        check();
      });
    await pc.setLocalDescription({
      type: 'offer',
      sdp: configureSdp((await pc.createOffer()).sdp!, this.audio.studio ? 'studio' : this.profile),
    });
    const sdp = await this.description(pc);
    if (generation !== this.generation) return;
    this.signal({ type: 'offer', sdp });
    this.screenMid = [...this.published].find(([, kind]) => kind === 'screen')?.[0].mid ?? '';
    this.signal({
      type: 'publishTracks',
      tracks: [...this.published].flatMap(([transceiver, kind]) =>
        transceiver.mid !== null && transceiver.sender.track ? [{ mid: transceiver.mid, kind }] : [],
      ),
    });
  }
  private async description(pc: RTCPeerConnection) {
    const sdp = await gatheredDescription(pc);
    // Enrich only the signaling copy: browsers can strip RID restrictions from localDescription.
    return configureVideoSdp(sdp, [...this.published].flatMap(([transceiver, kind]) => {
      const height = transceiver.sender.track?.getSettings().height;
      return (kind === 'screen' || kind === 'camera') && transceiver.mid !== null && height
        ? [{ mid: transceiver.mid, height, encodings: transceiver.sender.getParameters().encodings }]
        : [];
    }));
  }
  private attach(mid: string) {
    const info = this.tracks.get(mid),
      track = this.received.get(mid);
    if (!info || !track || this.media.some((m) => m.mid === mid)) return;
    const user = this.participants.get(info.participantId)?.user ?? info.participantId;
    const stream = new MediaStream([track]);
    this.media.push({ mid, user, kind: info.kind, stream });
    if (track.kind === 'audio' && this.context && this.destination) {
      const source = this.context.createMediaStreamSource(stream);
      const gain = this.context.createGain(),
        pan = this.context.createStereoPanner();
      source.connect(gain).connect(pan).connect(this.destination);
      // Chromium decodes a remote track only while a media element plays it; Web Audio alone gets silence.
      const sink = new Audio();
      sink.muted = true;
      sink.srcObject = stream;
      void sink.play().catch(() => {});
      this.sources.set(mid, { source, gain, pan, sink });
      this.mix(user);
    }
  }
  private detach(mid: string) {
    const route = this.sources.get(mid);
    route?.source.disconnect();
    route?.gain.disconnect();
    route?.pan.disconnect();
    if (route) {
      route.sink.pause();
      route.sink.srcObject = null;
    }
    this.sources.delete(mid);
    this.media = this.media.filter((m) => m.mid !== mid);
  }
  private mix(user: string) {
    const spatial = this.spatialMix[user] ?? { volume: 1, pan: 0 };
    for (const media of this.media) {
      if (media.user !== user) continue;
      const route = this.sources.get(media.mid);
      if (!route) continue;
      route.gain.gain.value = this.deafened ? 0 : spatial.volume * (this.manualVolume[user] ?? 1);
      route.pan.pan.value = spatial.pan;
    }
  }
  override setSpatialAudio(user: string, mix: { volume: number; pan: number }) {
    this.spatialMix[user] = mix;
    super.setSpatialAudio(user, { volume: this.manualVolume[user] ?? 1, pan: mix.pan });
    this.mix(user);
  }
  override setParticipantVolume(user: string, volume: number) {
    this.manualVolume[user] = Math.max(0, Math.min(1.5, volume));
    super.setParticipantVolume(user, this.manualVolume[user]);
    this.mix(user);
  }
  override resumeAudio() {
    void (async () => {
      await this.context?.resume();
      await this.output?.play();
      this.error = '';
    })().catch((error) => (this.error = errorMessage(error)));
  }
  private state() {
    this.signal({ type: 'setState', muted: this.muted, deafened: this.deafened });
  }
  override toggleMute() {
    this.muted = !this.muted;
    if (this.microphone) this.microphone.enabled = !this.muted;
    if (this.muted) this.levels[this.userId] = 0;
    this.state();
  }
  override toggleDeafen() {
    this.deafened = !this.deafened;
    for (const user of new Set(this.media.map((m) => m.user))) this.mix(user);
    this.state();
    void this.context?.resume();
    void this.output?.play().catch(() => {});
  }
  private receive(data: DataMsg) {
    if (!data || typeof data !== 'object') return;
    const user =
      data.participantId === this.self ? this.userId : this.participants.get(data.participantId)?.user;
    if (user) super.send({ ...data, participantId: user });
  }
  override send(data: DataMsg) {
    if (data.type === 'speaking') return;
    const message = { ...data, participantId: this.self };
    super.send({ ...data, participantId: this.userId });
    if (this.channel?.readyState === 'open') {
      this.channel.send(JSON.stringify(message));
    }
  }
  override setVideoQuality(mid: string, maxHeight: number) {
    this.signal({ type: 'setVideoQuality', mid, maxHeight: Math.max(0, Math.round(maxHeight)) });
  }
  private control(action: () => Promise<void>, cancelled: () => void = () => {}) {
    const generation = this.generation;
    this.localQueue = this.localQueue
      .then(async () => {
        if (generation === this.generation) await action();
        else cancelled();
      })
      .catch((error) => {
        this.error = errorMessage(error);
      });
  }
  private async addVideo(stream: MediaStream, kind: 'screen' | 'camera') {
    const pc = this.pc;
    if (!pc) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    for (const track of stream.getTracks()) {
      const trackKind = track.kind === 'audio' ? 'screenAudio' : kind;
      let transceiver: RTCRtpTransceiver;
      const init: RTCRtpTransceiverInit = { direction: 'sendonly', streams: [stream] };
      if (track.kind === 'video') init.sendEncodings = videoEncodings(kind);
      try {
        transceiver = pc.addTransceiver(track, init);
      } catch {
        transceiver = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
      }
      this.published.set(transceiver, trackKind);
      if (track.kind === 'video') {
        const parameters = transceiver.sender.getParameters();
        parameters.degradationPreference = kind === 'screen' ? 'maintain-resolution' : 'balanced';
        await transceiver.sender.setParameters(parameters).catch(() => {
          // Older browsers still use the capture constraints and content hint.
        });
      }
      if (track.kind === 'video')
        track.onended = () => {
          if (kind === 'screen' && this.display === stream) this.stopShare();
          if (kind === 'camera' && this.camera) this.stopFailedCamera('The camera disconnected.');
        };
    }
  }
  private async removeMedia(kinds: TrackKind[], stream?: MediaStream) {
    for (const [transceiver, kind] of this.published)
      if (kinds.includes(kind) && (!stream || stream.getTracks().some(track => track === transceiver.sender.track))) {
        transceiver.sender.track?.stop();
        await transceiver.sender.replaceTrack(null);
        transceiver.direction = 'inactive';
        this.published.delete(transceiver);
      }
  }
  override toggleShare() {
    if (this.sharing) this.stopShare();
    else this.changeShareSource();
  }

  private cancelShareRequest() {
    ++this.shareRequest;
    this.pendingDisplay?.getTracks().forEach(track => track.stop());
    this.pendingDisplay = undefined;
    this.shareBusy = false;
  }

  private stopShare() {
    const stream = this.display;
    if (!stream) return;
    this.cancelShareRequest();
    this.display = undefined;
    this.localScreen = null;
    this.sharing = false;
    this.shareError = '';
    this.screenMid = '';
    stream.getTracks().forEach(track => track.stop());
    if (this.pc) this.control(async () => {
      await this.removeMedia(['screen', 'screenAudio'], stream);
      await this.offer();
    });
  }

  async changeShareSource() {
    if (!this.room || !this.pc || this.shareBusy) return;
    this.shareError = '';
    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.shareError = 'Screen capture is unavailable here. Open Pingo in a browser that supports sharing over HTTPS.';
      return;
    }
    const request = ++this.shareRequest;
    const generation = this.generation;
    const previous = this.display;
    this.shareBusy = true;
    try {
      // Open the picker in the click gesture. Keep sending the previous source while it is open.
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: screenConstraints(this.shareMode),
        audio: true,
      });
      const discard = () => stream.getTracks().forEach(track => track.stop());
      if (request !== this.shareRequest) return discard();
      this.pendingDisplay = stream;
      this.control(async () => {
        if (request !== this.shareRequest) return discard();
        try {
          const video = stream.getVideoTracks()[0];
          if (!video) throw new Error('The selected screen is no longer available.');
          video.contentHint = this.shareMode === 'Text' ? 'detail' : 'motion';
          await this.addVideo(stream, 'screen');
          if (request !== this.shareRequest || video.readyState === 'ended') {
            throw new Error('The screen share ended.');
          }
          if (previous) await this.removeMedia(['screen', 'screenAudio'], previous);
          if (request !== this.shareRequest) throw new Error('The screen share ended.');
          this.pendingDisplay = undefined;
          this.display = this.localScreen = stream;
          this.sharing = true;
          await this.offer();
          if (this.display === stream && stream.getVideoTracks()[0]?.readyState !== 'live') this.stopShare();
        } catch (error) {
          discard();
          if (generation !== this.generation) return;
          const currentRequest = request === this.shareRequest;
          if (this.display === stream) this.stopShare();
          else await this.removeMedia(['screen', 'screenAudio'], stream);
          if (currentRequest) this.shareError = errorMessage(error);
        } finally {
          if (request === this.shareRequest) {
            this.pendingDisplay = undefined;
            this.shareBusy = false;
          }
        }
      }, discard);
    } catch (error) {
      if (request !== this.shareRequest) return;
      this.shareBusy = false;
      // Browsers use NotAllowedError for both cancelling the picker and denying permission.
      this.shareError = error instanceof DOMException && error.name === 'NotAllowedError'
        ? previous ? 'Still sharing your original screen.' : 'No screen was shared. Choose a source and allow capture to present.'
        : errorMessage(error);
    }
  }
  override toggleCamera() {
    if (!this.room || !this.pc || this.cameraBusy) return;
    this.cameraBusy = true;
    const generation = this.generation;
    if (!this.camera) {
      const capture = navigator.mediaDevices.getUserMedia({
        video: cameraConstraints(),
        audio: false,
      });
      void capture
        .then((stream) => {
          if (generation !== this.generation || !this.room) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          this.control(
            async () => {
              if (generation !== this.generation) {
                stream.getTracks().forEach((t) => t.stop());
                return;
              }
              this.cameraSource = stream;
              try {
                const blur = this.backgroundBlur ? await this.openCameraBlur(stream) : undefined;
                if (generation !== this.generation) {
                  blur?.stop();
                  stream.getTracks().forEach(track => track.stop());
                  return;
                }
                this.cameraBlur = blur;
                this.webcam = this.localCamera = blur?.stream ?? stream;
                this.camera = true;
                stream.getVideoTracks().forEach(track => {
                  track.contentHint = 'motion';
                  track.onended = () => { if (this.camera) this.stopFailedCamera('The camera disconnected.'); };
                });
                await this.addVideo(this.webcam, 'camera');
                if (generation !== this.generation) return;
                await this.offer();
              } catch (error) {
                if (generation === this.generation) {
                  this.stopCameraCapture();
                  await this.removeMedia(['camera']);
                } else return;
                throw error;
              } finally {
                if (generation === this.generation) this.cameraBusy = false;
              }
            },
            () => stream.getTracks().forEach((t) => t.stop()),
          );
        })
        .catch((error) => {
          if (generation === this.generation) {
            this.cameraBusy = false;
            this.error = errorMessage(error);
          }
        });
    } else
      this.control(async () => {
        try {
          this.stopCameraCapture();
          await this.removeMedia(['camera']);
          await this.offer();
        } finally {
          if (generation === this.generation) this.cameraBusy = false;
        }
      });
  }
  private async openCameraBlur(stream: MediaStream) {
    const startup = new AbortController();
    this.cameraBlurStartup = startup;
    try {
      return await BackgroundBlur.open(stream, (error) => {
        if (this.cameraSource === stream) this.stopFailedCamera(`Background blur stopped: ${errorMessage(error)}`);
      }, startup.signal);
    } finally {
      if (this.cameraBlurStartup === startup) this.cameraBlurStartup = undefined;
    }
  }
  private stopCameraCapture() {
    this.camera = false;
    this.localCamera = null;
    this.cameraBlurStartup?.abort();
    this.cameraBlurStartup = undefined;
    this.cameraBlur?.stop();
    this.cameraBlur = undefined;
    this.cameraSource?.getTracks().forEach(track => track.stop());
    this.cameraSource = this.webcam = undefined;
  }
  private stopFailedCamera(message: string) {
    this.stopCameraCapture();
    this.error = message;
    this.control(async () => {
      await this.removeMedia(['camera']);
      await this.offer();
    });
  }
  override setBackgroundBlur(enabled: boolean) {
    if (!this.backgroundBlurSupported || this.cameraBusy || enabled === this.backgroundBlur) return;
    if (!this.camera || !this.cameraSource) {
      super.setBackgroundBlur(enabled);
      return;
    }
    this.cameraBusy = true;
    const generation = this.generation;
    this.control(async () => {
      let blur: BackgroundBlur | undefined;
      const previous = this.cameraBlur;
      const source = this.cameraSource;
      const replaced: RTCRtpSender[] = [];
      try {
        if (!source) return;
        blur = enabled ? await this.openCameraBlur(source) : undefined;
        if (generation !== this.generation || !this.camera) { blur?.stop(); return; }
        const stream = blur?.stream ?? source;
        const track = stream.getVideoTracks()[0];
        for (const [transceiver, kind] of this.published) {
          if (kind !== 'camera') continue;
          await transceiver.sender.replaceTrack(track);
          replaced.push(transceiver.sender);
        }
        if (generation !== this.generation || !this.camera) { blur?.stop(); return; }
        await this.offer();
        if (generation !== this.generation || !this.camera) { blur?.stop(); return; }
        this.cameraBlur = blur;
        this.webcam = this.localCamera = stream;
        previous?.stop();
        super.setBackgroundBlur(enabled);
      } catch (error) {
        const oldTrack = (previous?.stream ?? source)?.getVideoTracks()[0];
        blur?.stop();
        if (generation !== this.generation) return;
        if (this.camera && oldTrack)
          try {
            for (const sender of replaced) await sender.replaceTrack(oldTrack);
          } catch {
            this.stopFailedCamera('Could not restore the camera after changing background blur.');
          }
        throw error;
      } finally {
        if (generation === this.generation) this.cameraBusy = false;
      }
    });
  }
  override setShareMode(mode: 'Text' | 'Motion') {
    super.setShareMode(mode);
    this.control(async () => {
      for (const track of this.display?.getVideoTracks() ?? []) {
        track.contentHint = mode === 'Text' ? 'detail' : 'motion';
        await track.applyConstraints(screenConstraints(mode));
      }
      if (this.display) await this.offer();
    });
  }
  private async selectSpeaker() {
    if (this.output && 'setSinkId' in this.output)
      await this.output.setSinkId(this.audio.speaker === 'default' ? '' : this.audio.speaker);
  }
  override configureAudio(settings: AudioSettings) {
    super.configureAudio(settings);
    localStorage.setItem('pingo-audio', JSON.stringify(settings));
    this.control(async () => {
      await this.selectSpeaker();
      if (!this.pc) return;
      const generation = this.generation;
      const options = { ...settings, studio: this.profile === 'studio' || settings.studio };
      if (this.microphone?.retune(options)) return;
      const microphone = await Microphone.open(options);
      if (generation !== this.generation) {
        microphone.stop();
        return;
      }
      microphone.enabled = !this.muted;
      for (const [transceiver, kind] of this.published)
        if (kind === 'audio') await transceiver.sender.replaceTrack(microphone.track);
      this.microphone?.stop();
      this.microphone = microphone;
      this.noiseEngine = microphone.engine;
      await this.offer();
    });
  }
  private async sampleStats(pc: RTCPeerConnection) {
    const stats = await pc.getStats();
    let received = 0,
      lost = 0,
      jitter = 0,
      rtt = 0;
    stats.forEach((report) => {
      if (report.type === 'inbound-rtp' && report.kind === 'audio') {
        received += report.packetsReceived ?? 0;
        lost += report.packetsLost ?? 0;
        jitter = Math.max(jitter, report.jitter ?? 0);
      }
      if (report.type === 'candidate-pair' && report.state === 'succeeded')
        rtt = Math.max(rtt, report.currentRoundTripTime ?? 0);
    });
    this.quality = qualityLabel({
      received: Math.max(0, received - this.previousPackets.received),
      lost: Math.max(0, lost - this.previousPackets.lost),
      jitter,
      rtt,
    });
    this.previousPackets = { received, lost };
  }
  private reconnect(generation: number) {
    if (generation !== this.generation || !this.room || this.reconnectTimer) return;
    const delay = this.retry.nextDelay();
    this.cleanup(delay !== null);
    if (delay === null) {
      this.connection = 'failed';
      this.error = 'Could not reconnect. Leave the call and join again.';
      return;
    }
    this.connection = 'reconnecting';
    const room = this.room,
      next = ++this.generation;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect(room, next).catch((error) => {
        if (next !== this.generation) return;
        this.error = errorMessage(error);
        this.reconnect(next);
      });
    }, delay);
  }
  private cleanup(preserveCapture = false) {
    this.cancelShareRequest();
    this.shareError = '';
    clearTimeout(this.renewalTimer);
    clearInterval(this.statsTimer);
    clearTimeout(this.disconnectTimer);
    if (this.socket) {
      this.socket.onopen = null;
      this.socket.onclose = null;
      this.socket.onmessage = null;
      this.socket.onerror = null;
      this.socket.close();
    }
    this.socket = undefined;
    this.pc?.close();
    this.pc = undefined;
    this.channel = undefined;
    for (const mid of this.sources.keys()) this.detach(mid);
    this.tracks.clear();
    this.received.clear();
    this.published.clear();
    this.participants.clear();
    this.microphone?.stop();
    this.microphone = undefined;
    if (this.cameraBusy) {
      this.stopCameraCapture();
      this.cameraBusy = false;
    }
    if (!preserveCapture) {
      this.stopCameraCapture();
      this.cameraBusy = false;
      this.display?.getTracks().forEach((track) => track.stop());
      this.display = undefined;
      this.localScreen = null;
      this.localCamera = null;
      this.sharing = false;
      this.camera = false;
    }
    if (this.output) {
      this.output.pause();
      this.output.srcObject = null;
      this.output = undefined;
    }
    void this.context?.close();
    this.context = undefined;
    this.destination = undefined;
    this.media = [];
    this.levels = {};
    this.previousPackets = { received: 0, lost: 0 };
    this.queue = Promise.resolve();
    this.localQueue = Promise.resolve();
  }
  override leave() {
    ++this.generation;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.cleanup();
    this.spatialMix = {};
    this.manualVolume = {};
    this.volumes = {};
    this.retry.connected();
    super.leave();
  }
}
