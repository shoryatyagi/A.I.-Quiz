"use client";

import { useEffect, useRef, useState } from "react";

// The initial permission prompt is separate from an actual exit during play.
export default function FullscreenAttempt({ children, onChange, onExpire, onExit }) {
  const [phase, setPhase] = useState("initial");
  const [seconds, setSeconds] = useState(5);
  const [message, setMessage] = useState("");
  const deadline = useRef(0);
  const ended = useRef(false);
  const entered = useRef(false);
  const callbacks = useRef({});
  callbacks.current = { onChange, onExpire };
  const dialog = useRef(null);
  const mounted = useRef(false);

  async function enter() {
    try {
      await document.documentElement.requestFullscreen();
    } catch {
      setMessage(document.fullscreenEnabled
        ? "Use the button below to allow fullscreen."
        : "Open the quiz in a browser window that allows fullscreen.");
    }
  }

  useEffect(() => {
    mounted.current = true;
    const root = document.documentElement;
    let timer;
    function tick() {
      if (!deadline.current || ended.current) return;
      const left = deadline.current - Date.now();
      setSeconds(Math.max(0, Math.ceil(left / 1000)));
      if (left <= 0) {
        ended.current = true;
        clearInterval(timer);
        callbacks.current.onExpire();
      }
    }
    function changed() {
      tick(); // Timers can be delayed while Chrome is in the background.
      if (ended.current) return;
      if (document.fullscreenElement === root) {
        if (deadline.current) callbacks.current.onChange("restored");
        entered.current = true;
        clearInterval(timer);
        deadline.current = 0;
        setPhase("playing");
        setMessage("");
      } else if (entered.current && !deadline.current) {
        deadline.current = Date.now() + 5000;
        callbacks.current.onChange("left");
        setSeconds(5);
        setPhase("warning");
        timer = setInterval(tick, 100);
      }
    }
    document.addEventListener("fullscreenchange", changed);
    document.addEventListener("visibilitychange", changed);
    changed();
    if (!entered.current && document.fullscreenEnabled && navigator.userActivation?.isActive) enter();
    return () => {
      clearInterval(timer);
      document.removeEventListener("fullscreenchange", changed);
      document.removeEventListener("visibilitychange", changed);
      mounted.current = false;
      queueMicrotask(() => {
        if (!mounted.current && document.fullscreenElement === root) document.exitFullscreen().catch(() => {});
      });
    };
  }, []);

  useEffect(() => {
    if (phase !== "playing" && !dialog.current?.open) dialog.current?.showModal();
  }, [phase]);

  return <>
    {entered.current && children}
    {phase !== "playing" && <dialog ref={dialog} onCancel={e => e.preventDefault()}
      aria-labelledby="fullscreen-title" className="fixed inset-0 m-auto max-w-sm rounded-xl p-6 shadow-xl backdrop:bg-black/70">
      <h2 id="fullscreen-title" className="text-lg font-bold">{phase === "warning" ? "Fullscreen violation" : "Your quiz is ready"}</h2>
      <p className="my-3">{phase === "warning"
        ? `Return to fullscreen within ${seconds} seconds or your attempt will end.`
        : "Start in fullscreen. During the quiz, leaving fullscreen for five seconds ends your attempt."}</p>
      {message && <p role="status" className="mb-3 text-sm">{message}</p>}
      <button autoFocus onClick={enter} className="rounded-lg bg-violet-700 px-4 py-2 text-white">
        {phase === "warning" ? "Return to fullscreen" : "Start in fullscreen"}
      </button>
      {phase === "initial" && <button className="ml-4 underline" onClick={onExit}>Leave quiz</button>}
    </dialog>}
  </>;
}
