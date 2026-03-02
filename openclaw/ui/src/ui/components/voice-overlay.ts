import { LitElement, html, css } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import type { VoiceTranscript } from "../controllers/voice-live.js";

export type VoiceStatus = "connecting" | "listening" | "speaking" | "muted" | "error";

@customElement("voice-overlay")
export class VoiceOverlay extends LitElement {
  @property({ type: String }) status: VoiceStatus = "connecting";
  @property({ type: String }) errorMessage = "";
  @property({ type: Array }) transcripts: VoiceTranscript[] = [];
  @property({ type: Boolean }) muted = false;

  @state() private expanded = false;
  @state() private posBottom = 80;
  @state() private posRight = 24;

  private dragging = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragStartBottom = 0;
  private dragStartRight = 0;

  static styles = css`
    :host {
      /* Floating: sits over UI without blocking it */
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 200;
    }

    /* ── FAB anchor — positioned via CSS custom properties set inline ── */
    .fab-anchor {
      position: absolute;
      bottom: var(--vfab-bottom, 80px);
      right: var(--vfab-right, 24px);
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      pointer-events: auto;
    }

    /* ── Expanded panel ── */
    .panel {
      background: var(--color-bg, #1a1a1a);
      border: 1px solid var(--color-border, #333);
      border-radius: 12px;
      width: min(320px, 80vw);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
    }

    .panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 14px;
      border-bottom: 1px solid var(--color-border, #333);
      font-weight: 600;
      font-size: 0.875rem;
      user-select: none;
    }

    .status-label {
      font-size: 0.8rem;
      color: var(--color-text-muted, #aaa);
    }

    .transcripts {
      max-height: 180px;
      overflow-y: auto;
      padding: 8px 14px 10px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 0.82rem;
    }

    .transcript-line {
      display: flex;
      gap: 6px;
    }

    .transcript-role {
      font-weight: 600;
      min-width: 28px;
      color: var(--color-accent, #4f8ef7);
      flex-shrink: 0;
    }

    .transcript-text {
      color: var(--color-text, #eee);
    }

    .error-msg {
      color: #fc8181;
      font-size: 0.82rem;
      padding: 6px 14px 10px;
    }

    .panel-footer {
      display: flex;
      gap: 8px;
      padding: 8px 14px;
      border-top: 1px solid var(--color-border, #333);
      justify-content: flex-end;
    }

    .panel-footer button {
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid var(--color-border, #444);
      background: var(--color-btn-bg, #2a2a2a);
      color: var(--color-text, #eee);
      cursor: pointer;
      font-size: 0.8rem;
    }

    .panel-footer button:hover {
      background: var(--color-btn-hover, #383838);
    }

    .panel-footer button.end {
      border-color: #c53030;
      color: #fc8181;
    }

    /* ── FAB pill button ── */
    .fab {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 0 16px 0 12px;
      height: 48px;
      border-radius: 24px;
      border: none;
      cursor: grab;
      background: var(--color-accent, #4f8ef7);
      color: #fff;
      font-size: 0.875rem;
      font-weight: 600;
      box-shadow: 0 4px 16px rgba(79, 142, 247, 0.45);
      user-select: none;
      transition: box-shadow 0.15s, transform 0.1s;
    }

    .fab:hover {
      box-shadow: 0 6px 20px rgba(79, 142, 247, 0.6);
    }

    .fab:active {
      cursor: grabbing;
      transform: scale(0.97);
    }

    .fab.connecting {
      background: var(--color-text-muted, #666);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
    }

    .fab.error {
      background: #c53030;
      box-shadow: 0 4px 12px rgba(197, 48, 48, 0.4);
    }

    .fab.muted {
      background: var(--color-btn-bg, #2a2a2a);
      border: 1px solid var(--color-border, #444);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
    }

    /* ── Mic icon with ripple when active ── */
    .mic-icon {
      width: 22px;
      height: 22px;
      position: relative;
      flex-shrink: 0;
    }

    .mic-icon svg {
      width: 22px;
      height: 22px;
    }

    .mic-ripple {
      position: absolute;
      inset: -4px;
      border-radius: 50%;
      border: 2px solid rgba(255, 255, 255, 0.5);
      animation: mic-pulse 1.2s ease-out infinite;
    }

    .mic-ripple:nth-child(2) {
      animation-delay: 0.4s;
    }

    @keyframes mic-pulse {
      0% { transform: scale(0.8); opacity: 0.8; }
      100% { transform: scale(1.7); opacity: 0; }
    }

    .fab-label {
      pointer-events: none;
    }
  `;

  private get fabStatusClass(): string {
    if (this.status === "error") return "error";
    if (this.status === "muted") return "muted";
    if (this.status === "connecting") return "connecting";
    return "";
  }

  private get fabLabel(): string {
    switch (this.status) {
      case "connecting": return "Connecting…";
      case "listening": return "Listening";
      case "speaking": return "Speaking";
      case "muted": return "Muted";
      case "error": return "Error";
    }
  }

  private handleMuteToggle() {
    this.dispatchEvent(new CustomEvent("toggle-mute", { bubbles: true, composed: true }));
  }

  private handleEnd() {
    this.dispatchEvent(new CustomEvent("end-session", { bubbles: true, composed: true }));
  }

  private handleFabClick(e: MouseEvent) {
    // Only toggle panel if not a drag
    if (!this.dragging) {
      this.expanded = !this.expanded;
    }
    e.stopPropagation();
  }

  private handleDragStart(e: MouseEvent) {
    this.dragging = false;
    this.dragStartX = e.clientX;
    this.dragStartY = e.clientY;
    this.dragStartBottom = this.posBottom;
    this.dragStartRight = this.posRight;

    const onMove = (me: MouseEvent) => {
      const dx = me.clientX - this.dragStartX;
      const dy = me.clientY - this.dragStartY;
      if (Math.abs(dx) + Math.abs(dy) > 4) {
        this.dragging = true;
      }
      if (this.dragging) {
        this.posBottom = Math.max(8, this.dragStartBottom - dy);
        this.posRight = Math.max(8, this.dragStartRight - dx);
      }
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      // Reset drag flag after click handler fires
      requestAnimationFrame(() => { this.dragging = false; });
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  render() {
    const isActive = this.status === "listening" || this.status === "speaking";

    return html`
      <div
        class="fab-anchor"
        style="--vfab-bottom: ${this.posBottom}px; --vfab-right: ${this.posRight}px;"
      >
        ${this.expanded
          ? html`
            <div class="panel">
              <div class="panel-header">
                <span>🎤 Voice Chat</span>
                <span class="status-label">${this.fabLabel}</span>
              </div>
              ${this.status === "error"
                ? html`<div class="error-msg">${this.errorMessage}</div>`
                : ""}
              ${this.transcripts.length > 0
                ? html`
                  <div class="transcripts">
                    ${repeat(
                      this.transcripts,
                      (_t, i) => i,
                      (t) => html`
                        <div class="transcript-line">
                          <span class="transcript-role">${t.role === "user" ? "You" : "AI"}</span>
                          <span class="transcript-text">${t.text}</span>
                        </div>
                      `,
                    )}
                  </div>`
                : ""}
              <div class="panel-footer">
                <button @click=${this.handleMuteToggle}>
                  ${this.muted ? "🔊 Unmute" : "🔇 Mute"}
                </button>
                <button class="end" @click=${this.handleEnd}>⏹ End</button>
              </div>
            </div>`
          : ""}

        <button
          class="fab ${this.fabStatusClass}"
          @mousedown=${this.handleDragStart}
          @click=${this.handleFabClick}
        >
          <span class="mic-icon">
            <svg viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V20H9v2h6v-2h-2v-2.08A7 7 0 0 0 19 11h-2z"/>
            </svg>
            ${isActive
              ? html`<span class="mic-ripple"></span><span class="mic-ripple"></span>`
              : ""}
          </span>
          <span class="fab-label">${this.fabLabel}</span>
        </button>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "voice-overlay": VoiceOverlay;
  }
}
