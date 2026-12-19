import { useCallback, useEffect, useRef, useState } from "react";

export interface UseVoiceModeOptions {
  conversationId: string | null;
  onTurnComplete?: () => void;
  /**
   * Create the conversation when voice starts in a draft (nothing open yet).
   * Answers with its id, or null if it could not be made.
   */
  ensureConversation?: () => Promise<string | null>;
}

export interface VoiceModeState {
  active: boolean;
  status: "idle" | "connecting" | "open" | "error";
  model?: string | null;
  isSpeaking: boolean;
  isWorking: boolean;
  extendedThinking: boolean;
  toggleExtendedThinking: () => void;
  thinkingLevel: "low" | "medium" | "high";
  setThinkingLevel: (level: "low" | "medium" | "high") => void;
  isMuted: boolean;
  error: string | null;
  analyserNode: AnalyserNode | null;
  startVoice: () => Promise<void>;
  stopVoice: () => void;
  toggleMute: () => void;
}

export function useVoiceMode({ conversationId, onTurnComplete, ensureConversation }: UseVoiceModeOptions): VoiceModeState {
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState<"idle" | "connecting" | "open" | "error">("idle");
  const [model, setModel] = useState<string | null>(null);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isWorking, setIsWorking] = useState(false);
  const [extendedThinking, setExtendedThinking] = useState(true);
  const [thinkingLevel, setThinkingLevelState] = useState<"low" | "medium" | "high">("high");
  const readyRef = useRef(false);
  const [isMuted, setIsMuted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [analyserNode, setAnalyserNode] = useState<AnalyserNode | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const queuedSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const nextPlayTimeRef = useRef<number>(0);
  const isMutedRef = useRef(false);
  // Invalidate async microphone setup when stopped or switched to another chat.
  const generation = useRef(0);

  // Sync ref
  isMutedRef.current = isMuted;

  const cleanup = useCallback(() => {
    generation.current += 1;
    readyRef.current = false;
    // 1. Stop mic tracks
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }

    // 2. Disconnect processor
    if (processorRef.current) {
      processorRef.current.onaudioprocess = null;
      processorRef.current.disconnect();
      processorRef.current = null;
    }

    // 3. Stop queued audio sources
    for (const source of queuedSourcesRef.current) {
      try {
        source.stop();
        source.disconnect();
      } catch {
        // Ignored
      }
    }
    queuedSourcesRef.current = [];

    // 4. Close WebSocket
    if (wsRef.current) {
      // A deliberate stop must not let a late close event clean up a new session.
      wsRef.current.onopen = null;
      wsRef.current.onmessage = null;
      wsRef.current.onerror = null;
      wsRef.current.onclose = null;
      try {
        if (wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: "stop" }));
        }
        wsRef.current.close();
      } catch {
        // Ignored
      }
      wsRef.current = null;
    }

    // 5. Close AudioContext
    if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }

    setIsWorking(false);
    setActive(false);
    setStatus("idle");
    setModel(null);
    setIsSpeaking(false);
    setAnalyserNode(null);
  }, []);

  // Stop when you move to another conversation — but not when the move is the
  // draft becoming the conversation this session just created for itself.
  const adopting = useRef<string | null>(null);
  const previousId = useRef(conversationId);
  useEffect(() => {
    if (previousId.current === conversationId) return;
    const adopted = previousId.current == null && conversationId != null && conversationId === adopting.current;
    previousId.current = conversationId;
    adopting.current = null;
    if (!adopted) cleanup();
  }, [conversationId, cleanup]);

  // And on unmount.
  useEffect(() => () => cleanup(), [cleanup]);

  const startVoice = useCallback(async () => {
    let targetId = conversationId;
    if (!targetId) {
      targetId = (await ensureConversation?.()) ?? null;
      if (!targetId) return;
      adopting.current = targetId;
    }

    cleanup();
    const attempt = generation.current;
    try {
      setError(null);
      setStatus("connecting");

      // 1. Initialize AudioContext
      const AudioCtxClass = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const audioCtx = new AudioCtxClass();
      audioCtxRef.current = audioCtx;
      if (audioCtx.state === "suspended") {
        await audioCtx.resume();
      }
      if (generation.current !== attempt) return;
      nextPlayTimeRef.current = audioCtx.currentTime;

      // 2. Analyser for retro wiggly line visualizer
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      setAnalyserNode(analyser);

      // 3. Microphone capture
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (generation.current !== attempt) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      stream.getAudioTracks().forEach((track) => { track.enabled = !isMutedRef.current; });
      mediaStreamRef.current = stream;

      const micSource = audioCtx.createMediaStreamSource(stream);
      micSource.connect(analyser);

      // 4. ScriptProcessor to extract 16kHz PCM audio chunks
      // Buffer size 4096 gives ~85ms at 48kHz or ~256ms at 16kHz
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;

      processor.onaudioprocess = (e) => {
        if (!readyRef.current || isMutedRef.current || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;

        const inputData = e.inputBuffer.getChannelData(0);
        // Resample input to 16kHz PCM if needed
        const inputRate = audioCtx.sampleRate;
        const targetRate = 16000;
        const ratio = inputRate / targetRate;
        const targetLength = Math.round(inputData.length / ratio);
        const pcm16 = new Int16Array(targetLength);

        for (let i = 0; i < targetLength; i++) {
          const srcIndex = Math.round(i * ratio);
          const sample = Math.max(-1, Math.min(1, inputData[srcIndex] ?? 0));
          pcm16[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        }

        // Convert pcm16 to base64
        const uint8 = new Uint8Array(pcm16.buffer);
        let binary = "";
        const len = uint8.byteLength;
        for (let i = 0; i < len; i++) {
          binary += String.fromCharCode(uint8[i]!);
        }
        const base64Pcm = btoa(binary);

        wsRef.current.send(
          JSON.stringify({
            type: "audio",
            data: base64Pcm,
          }),
        );
      };

      micSource.connect(processor);
      // Dummy destination so processor runs
      processor.connect(audioCtx.destination);

      // 5. Connect WebSocket
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${proto}//${window.location.host}/api/chat/${encodeURIComponent(targetId)}/voice`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        setStatus("connecting");
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            type: string;
            model?: string;
            data?: string;
            mimeType?: string;
            text?: string;
            message?: string;
            reason?: string;
            working?: boolean;
            thinking?: boolean;
            thinkingLevel?: "low" | "medium" | "high";
          };

          if (msg.type === "ready") {
            readyRef.current = true;
            if (typeof msg.model === "string" && msg.model) setModel(msg.model);
            if (typeof msg.thinking === "boolean") setExtendedThinking(msg.thinking);
            if (msg.thinkingLevel) setThinkingLevelState(msg.thinkingLevel);
            setStatus("open");
            setActive(true);
          } else if (msg.type === "reconnecting") {
            readyRef.current = false;
            stopAudioPlayback();
            setIsSpeaking(false);
            setStatus("connecting");
          } else if (msg.type === "mode_change_rejected") {
            readyRef.current = true;
            setStatus("open");
            setError(msg.message ?? "Wait for the current response to finish.");
          } else if (msg.type === "audio" && msg.data) {
            // Play received audio at the sample rate advertised in mimeType (e.g. 48000 for AmphionLive dots, 24000 for Gemini Live)
            playPcmAudio(msg.data, msg.mimeType, audioCtx, analyser);
            setIsSpeaking(true);
          } else if (msg.type === "interrupted") {
            // User interrupted the model: cut off playback
            stopAudioPlayback();
            setIsSpeaking(false);
          } else if (msg.type === "notice") {
            // Something to see on screen; the session carries on.
            setError(msg.message ?? null);
          } else if (msg.type === "interaction_status") {
            setIsWorking(Boolean(msg.working));
          } else if (msg.type === "audio_turn_complete") {
            setIsSpeaking(false);
          } else if (msg.type === "turn_complete") {
            setIsSpeaking(false);
            onTurnComplete?.();
          } else if (msg.type === "error") {
            setError(msg.message ?? "Voice stream error");
            cleanup();
            setStatus("error");
          } else if (msg.type === "close") {
            setError(msg.reason || "The voice session ended. Try starting it again.");
            cleanup();
            setStatus("error");
          }
        } catch {
          // Ignored
        }
      };

      ws.onerror = () => {
        setError("WebSocket connection failed");
        cleanup();
        setStatus("error");
      };

      ws.onclose = (event) => {
        setError((current) => current ?? (event.reason || "The voice connection closed. Try starting it again."));
        cleanup();
        setStatus("error");
      };
    } catch (err) {
      if (generation.current !== attempt) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      cleanup();
      setStatus("error");
    }
  }, [conversationId, cleanup, onTurnComplete, ensureConversation]);

  const stopAudioPlayback = () => {
    for (const source of queuedSourcesRef.current) {
      try {
        source.stop();
        source.disconnect();
      } catch {
        // Ignored
      }
    }
    queuedSourcesRef.current = [];
    if (audioCtxRef.current) {
      nextPlayTimeRef.current = audioCtxRef.current.currentTime;
    }
  };

  const playPcmAudio = (
    base64Data: string,
    mimeType: string | undefined,
    audioCtx: AudioContext,
    analyser: AnalyserNode,
  ) => {
    try {
      const binaryString = atob(base64Data);
      const len = binaryString.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }

      const int16 = new Int16Array(bytes.buffer);
      const rateMatch = mimeType?.match(/rate=(\d+)/);
      const parsedRate = rateMatch ? Number.parseInt(rateMatch[1]!, 10) : NaN;
      const sampleRate = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 24000;
      const audioBuffer = audioCtx.createBuffer(1, int16.length, sampleRate);
      const channelData = audioBuffer.getChannelData(0);

      for (let i = 0; i < int16.length; i++) {
        channelData[i] = int16[i]! / 32768.0;
      }

      const source = audioCtx.createBufferSource();
      source.buffer = audioBuffer;

      // Connect source to speaker and analyser
      source.connect(audioCtx.destination);
      source.connect(analyser);

      const currentTime = audioCtx.currentTime;
      const startTime = Math.max(currentTime, nextPlayTimeRef.current);
      source.start(startTime);
      nextPlayTimeRef.current = startTime + audioBuffer.duration;

      queuedSourcesRef.current.push(source);
      source.onended = () => {
        const idx = queuedSourcesRef.current.indexOf(source);
        if (idx !== -1) queuedSourcesRef.current.splice(idx, 1);
        if (queuedSourcesRef.current.length === 0) {
          setIsSpeaking(false);
        }
      };
    } catch {
      // Ignored
    }
  };

  const toggleExtendedThinking = useCallback(() => {
    if (!readyRef.current || isWorking || isSpeaking || wsRef.current?.readyState !== WebSocket.OPEN) return;
    readyRef.current = false;
    setError(null);
    setStatus("connecting");
    wsRef.current.send(JSON.stringify({ type: "set_extended_thinking", enabled: !extendedThinking }));
  }, [extendedThinking, isWorking, isSpeaking]);

  const setThinkingLevel = useCallback((level: "low" | "medium" | "high") => {
    if (!readyRef.current || isWorking || isSpeaking || wsRef.current?.readyState !== WebSocket.OPEN) return;
    readyRef.current = false;
    setError(null);
    setStatus("connecting");
    wsRef.current.send(JSON.stringify({ type: "set_thinking_level", level }));
  }, [isWorking, isSpeaking]);

  const stopVoice = useCallback(() => {
    cleanup();
  }, [cleanup]);

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getAudioTracks().forEach((track) => {
          track.enabled = !next;
        });
      }
      return next;
    });
  }, []);

  return {
    active,
    status,
    model,
    isSpeaking,
    isWorking,
    extendedThinking,
    toggleExtendedThinking,
    thinkingLevel,
    setThinkingLevel,
    isMuted,
    error,
    analyserNode,
    startVoice,
    stopVoice,
    toggleMute,
  };
}
