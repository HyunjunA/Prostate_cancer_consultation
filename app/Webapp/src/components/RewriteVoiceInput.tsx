"use client";

import React from "react";

import { useSpeechToText } from "@/hooks/useSpeechToText";

import SttLoadingModal from "./SttLoadingModal";

interface Props {
  isDarkMode: boolean;
  /** Receives one recognised sentence at a time, as the doctor speaks. */
  onText: (text: string) => void;
}

const cx = (...classes: (string | false | null | undefined)[]) =>
  classes.filter(Boolean).join(" ");

const MicIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    strokeWidth={2}
  >
    <path
      strokeLinecap="round"
      strokeLinejoin="round"
      d="M12 15a3 3 0 003-3V6a3 3 0 10-6 0v6a3 3 0 003 3z"
    />
    <path
      strokeLinecap="round"
      strokeLinejoin="round"
      d="M19 11a7 7 0 01-14 0M12 18v3"
    />
  </svg>
);

/**
 * Microphone button for the Re-write Practice input.
 *
 * Speech becomes text inside the browser, so no consultation audio is uploaded
 * anywhere — see src/lib/sttConstants.ts. Typing still works exactly as before;
 * this only ever appends to what is already in the box.
 */
const RewriteVoiceInput: React.FC<Props> = ({ isDarkMode, onText }) => {
  const {
    supported,
    unsupportedReason,
    status,
    assets,
    compact,
    speaking,
    error,
    start,
    stop,
    cancel,
  } = useSpeechToText({ onText });

  const active = status === "loading" || status === "listening";
  // "finishing" is the worker transcribing what was still buffered when Stop was
  // pressed. Clicking again during it would start a dictation that the pending
  // flush is about to tear down, so the button waits it out instead.
  const busy = status === "finishing";
  // No percentage here any more: the load is several files fetched in
  // parallel, and a single number for it either ran backwards or sat at 100
  // through the warm-up. The detail lives in SttLoadingModal, which has room
  // to name what is actually being fetched.
  const label = !supported
    ? "Voice unavailable"
    : status === "loading"
      ? "Preparing…"
      : status === "finishing"
        ? "Finishing…"
        : status === "listening"
          ? speaking
            ? "Listening…"
            : "Stop"
          : "Speak";

  return (
    // The onboarding tour spotlights this wrapper, so the anchor stays put
    // whether or not the error message beside the button is showing.
    <div data-tour="rewrite-voice-button" className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        {status === "loading" && (
          <SttLoadingModal
            isDarkMode={isDarkMode}
            assets={assets}
            compact={compact}
            onCancel={cancel}
          />
        )}

        <button
          type="button"
          onClick={() => (active ? stop() : void start())}
          disabled={!supported || busy}
          aria-pressed={status === "listening"}
          title={
            unsupportedReason ??
            "Dictate your rewrite — speech is transcribed in your browser and the audio is never uploaded"
          }
          className={cx(
            "inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-sm font-semibold transition-all",
            !supported
              ? isDarkMode
                ? "border-slate-700 text-slate-500 cursor-not-allowed"
                : "border-slate-200 text-slate-400 cursor-not-allowed"
              : status === "listening"
                ? isDarkMode
                  ? "border-rose-500 bg-rose-500/15 text-rose-300"
                  : "border-rose-500 bg-rose-50 text-rose-600"
                : isDarkMode
                  ? "border-slate-600 text-cyan-400 hover:border-cyan-500 hover:bg-cyan-500/10"
                  : "border-slate-300 text-cyan-600 hover:border-cyan-400 hover:bg-cyan-50",
          )}
        >
          <MicIcon
            className={cx("w-4 h-4", speaking && "animate-pulse")}
          />
          {label}
        </button>

        {error && (
          <span
            className={cx(
              "text-xs font-medium",
              isDarkMode ? "text-red-400" : "text-red-600",
            )}
          >
            {error}
          </span>
        )}

        {/* Warning shown while actively listening, and while the last sentence
            is still being transcribed — that is exactly when the text is still
            changing under the doctor. */}
        {(status === "listening" || status === "finishing") && (
          <span
            className={cx(
              "text-xs px-2 py-1 rounded-md font-medium leading-snug max-w-xs",
              isDarkMode
                ? "bg-amber-900/40 text-amber-300 border border-amber-700/50"
                : "bg-amber-50 text-amber-700 border border-amber-200",
            )}
          >
            <span role="status">
              {status === "finishing"
                ? "Finishing transcription…"
                : speaking
                  ? "Speech detected. Pause to see your words above."
                  : "Listening for speech…"}
            </span>{" "}
            Review the text before clicking Score.
          </span>
        )}
      </div>

      {/* Supported browser — brief privacy note on idle. */}
      {supported && status === "idle" && (
        <p className={cx(
          "text-xs leading-snug",
          isDarkMode ? "text-slate-500" : "text-slate-400",
        )}>
          Audio stays in your browser — never uploaded.
        </p>
      )}

      {/* Unsupported browser — the feature check in useSpeechToText detected
          a missing API (secure context, getUserMedia, AudioWorklet, or module
          Worker). Ask the user to switch to a browser that passes all checks. */}
      {!supported && (
        <p className={cx(
          "text-xs px-2 py-1.5 rounded-md leading-snug max-w-xs",
          isDarkMode
            ? "bg-slate-800 text-amber-400 border border-slate-700"
            : "bg-amber-50 text-amber-700 border border-amber-200",
        )}>
          Voice input is not supported in this browser.
          Please switch to <strong>Chrome</strong> or <strong>Edge</strong>.
        </p>
      )}
    </div>
  );
};

export default RewriteVoiceInput;
