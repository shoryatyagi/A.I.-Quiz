"use client";

import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/context/AuthContext";
import { API_URL } from "@/lib/api";

const WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm";
const FACE_MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

// The Emscripten loader reads Module.printErr when it creates the WASM runtime.
let loading = Promise.resolve();
function loadLandmarker(task, fileset, options) {
  const create = async () => {
    const wasmOptions = {
      ...window.Module,
      printErr(line) {
        if (String(line).trim() === "INFO: Created TensorFlow Lite XNNPACK delegate for CPU.") {
          console.info(line);
        } else {
          console.error(line);
        }
      },
    };
    window.Module = wasmOptions;
    try {
      return await task.createFromOptions(fileset, options);
    } finally {
      if (window.Module === wasmOptions) delete window.Module;
    }
  };
  const result = loading.then(create);
  loading = result.catch(() => {});
  return result;
}

const EVENT_LABELS = {
  FACE_MISSING: "Your face is not visible. Please stay in the camera frame.",
  MULTIPLE_FACES: "More than one face is visible. Please make sure you are alone.",
  GAZE_AWAY: "Your gaze has been away from the screen for several seconds.",
  MOUTH_MOVING: "Repeated mouth movement detected. Please avoid speaking during the quiz.",
  TAB_HIDDEN: "You switched away from the quiz tab. Return to the quiz.",
};

export default function ProctorMonitor({ active, mode, roomCode, playerName, onReady, onCameraLost }) {
  const { user } = useAuth();
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const detectorRef = useRef(null);
  const faceMissingSinceRef = useRef(null);
  const gazeAwaySinceRef = useRef(null);
  const mouthMovementCountRef = useRef(0);
  const lastEventRef = useRef({});
  const enabled = true;
  const callbacks = useRef({});
  callbacks.current = { onReady, onCameraLost };
  const [error, setError] = useState("");
  const [latestEvent, setLatestEvent] = useState("");

  useEffect(() => {
    if (!active || !enabled) return undefined;
    let cancelled = false;
    let timer;

    const reportEvent = async (eventType) => {
      const now = Date.now();
      if (now - (lastEventRef.current[eventType] || 0) < 10000) return;
      lastEventRef.current[eventType] = now;
      setLatestEvent(EVENT_LABELS[eventType]);
      try {
        const token = await user?.getIdToken?.();
        await fetch(`${API_URL}/api/proctor/events`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            eventType,
            mode,
            roomCode: mode === "multiplayer" ? roomCode : undefined,
            playerName: mode === "multiplayer" ? playerName : user?.name,
            occurredAt: new Date(now).toISOString(),
          }),
        });
      } catch (requestError) {
        console.error("Unable to report proctor event", requestError);
      }
    };

    const checkFrame = async () => {
      if (cancelled || !videoRef.current || videoRef.current.readyState < 2) {
        if (!cancelled) timer = window.setTimeout(checkFrame, 1200);
        return;
      }
      try {
        const result = detectorRef.current.detectForVideo(videoRef.current, performance.now());
        const faces = result.faceLandmarks || [];
        const now = Date.now();
        if (faces.length === 0) {
          faceMissingSinceRef.current ??= now;
          if (now - faceMissingSinceRef.current >= 3000) reportEvent("FACE_MISSING");
        } else {
          faceMissingSinceRef.current = null;
          if (faces.length > 1) reportEvent("MULTIPLE_FACES");

          // Iris landmarks (468/473) compared with both eye corners estimate
          // sustained horizontal gaze away from the screen.
          const landmarks = faces[0];
          if (landmarks.length > 473) {
            const normalizedIrisPosition = (iris, firstCorner, secondCorner) => {
              const low = Math.min(firstCorner.x, secondCorner.x);
              const span = Math.max(0.001, Math.abs(firstCorner.x - secondCorner.x));
              return (iris.x - low) / span;
            };
            const leftPosition = normalizedIrisPosition(landmarks[468], landmarks[33], landmarks[133]);
            const rightPosition = normalizedIrisPosition(landmarks[473], landmarks[362], landmarks[263]);
            const lookingAway = [leftPosition, rightPosition].some((position) => position < 0.18 || position > 0.82);
            if (lookingAway) {
              gazeAwaySinceRef.current ??= now;
              if (now - gazeAwaySinceRef.current >= 3500) reportEvent("GAZE_AWAY");
            } else {
              gazeAwaySinceRef.current = null;
            }
          }

          // Relative lip opening is less sensitive to camera distance than a
          // fixed pixel threshold. Require repeated frames before flagging.
          const lipGap = Math.abs(landmarks[14].y - landmarks[13].y);
          const faceHeight = Math.max(0.001, Math.abs(landmarks[152].y - landmarks[10].y));
          if (lipGap / faceHeight > 0.06) {
            mouthMovementCountRef.current += 1;
            if (mouthMovementCountRef.current >= 4) {
              reportEvent("MOUTH_MOVING");
              mouthMovementCountRef.current = 0;
            }
          } else {
            mouthMovementCountRef.current = Math.max(0, mouthMovementCountRef.current - 1);
          }
        }
      } catch (detectionError) {
        console.error("MediaPipe face landmark inference failed:", detectionError);
        setError(detectionError?.message || "The camera check could not analyze this frame.");
      }
      if (!cancelled) timer = window.setTimeout(checkFrame, 1200);
    };

    async function startMonitoring() {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Camera access is not available in this browser.");
        }
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        const track = stream.getVideoTracks()[0];
        track.onended = () => { if (!cancelled) callbacks.current.onCameraLost(); };
        track.onmute = () => { if (!cancelled) callbacks.current.onCameraLost(); };

        if (videoRef.current) videoRef.current.srcObject = stream;
        setError("Loading face detection model…");
        const { FaceLandmarker, FilesetResolver } = await import("@mediapipe/tasks-vision");
        const vision = await FilesetResolver.forVisionTasks(WASM_URL);
        if (cancelled) return;
        const detector = await loadLandmarker(FaceLandmarker, vision, {
          baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate: "CPU" },
          runningMode: "VIDEO",
          numFaces: 3,
          minFaceDetectionConfidence: 0.5,
          minFacePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        });
        if (cancelled) {
          detector.close();
          return;
        }
        detectorRef.current = detector;
        setError("");
        callbacks.current.onReady();
        timer = window.setTimeout(checkFrame, 1200);
      } catch (cameraError) {
        if (cancelled) return;
        setError(cameraError?.name === "NotAllowedError"
          ? "Camera permission was denied. Allow camera access in your browser settings to enable proctoring."
          : cameraError?.message || "Could not start the camera.");
      }
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") reportEvent("TAB_HIDDEN");
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    startMonitoring();
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.clearTimeout(timer);
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      detectorRef.current?.close?.();
      detectorRef.current = null;
    };
  }, [active, enabled, mode, roomCode, playerName, user]);

  if (!active) return null;
  return (
    <section className="mx-auto my-4 w-full max-w-3xl rounded-xl border border-violet-200 bg-white p-4 shadow-sm" aria-label="Exam proctoring">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-bold text-slate-900">Camera proctoring</h2>
          <p className="text-sm text-slate-600">Camera access is required to begin. Keep your camera enabled throughout the quiz.</p>
        </div>

      </div>
      {enabled && <video ref={videoRef} autoPlay muted playsInline className="mt-3 max-h-52 rounded-lg bg-slate-900" />}
      {error && <p role="alert" className="mt-3 text-sm text-amber-800">{error}</p>}
      {latestEvent && <p role="status" className="mt-3 text-sm font-medium text-red-700">{latestEvent}</p>}
      {enabled && !error && <p className="mt-2 text-xs text-slate-500">Face, eye, and mouth checks run locally. Only event types and timestamps are sent. Leaving this tab is logged; browser security prevents the quiz from blocking tab changes.</p>}
    </section>
  );
}
