<script>
  import { isDark, detectSystemTheme } from "../lib/theme.js";
  const dark =
    isDark() ||
    new URLSearchParams(window.location.search).get("__theme") === "dark" ||
    detectSystemTheme() === "dark";
  const logoSrc = dark
    ? "/static/trackio/trackio_logo_dark.png"
    : "/static/trackio/trackio_logo_light.png";
</script>

<div class="trackio-loading" role="status" aria-live="polite">
  <div class="logo-stack">
    <div class="logo-base">
      <img src={logoSrc} alt="" class="logo-img" />
    </div>
    <div class="logo-overlay" aria-hidden="true">
      <img src={logoSrc} alt="" class="logo-img logo-img--gray" />
    </div>
  </div>
  <div class="loading-spinner" aria-hidden="true"></div>
  <span class="sr-only loading-label">Loading</span>
</div>

<style>
  .trackio-loading {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    width: 100%;
    min-height: min(70vh, 640px);
    padding: 32px 24px;
    box-sizing: border-box;
    background: transparent;
  }

  .logo-stack {
    position: relative;
    width: min(100%, 200px);
    max-width: min(92vw, 200px);
    line-height: 0;
    background: transparent;
    isolation: isolate;
  }

  .logo-base {
    display: block;
    background: transparent;
  }

  .logo-img {
    width: 100%;
    height: auto;
    display: block;
    background: transparent;
  }

  .logo-overlay {
    position: absolute;
    left: 0;
    top: 0;
    width: 100%;
    animation: trackio-logo-sweep 4s linear infinite;
    pointer-events: none;
    background: transparent;
  }

  .logo-overlay .logo-img {
    width: 100%;
    height: auto;
    object-position: left center;
  }

  .logo-img--gray {
    filter: grayscale(1);
  }

  @keyframes trackio-logo-sweep {
    0% {
      clip-path: inset(0 0 0 0);
    }
    50% {
      clip-path: inset(0 0 0 100%);
    }
    100% {
      clip-path: inset(0 0 0 0);
    }
  }

  .loading-spinner {
    display: none;
    width: 28px;
    height: 28px;
    border: 2.5px solid var(--border-color-primary, #e5e7eb);
    border-top-color: var(--body-text-color-subdued, #6b7280);
    border-radius: 50%;
    animation: trackio-spinner-rotate 0.8s linear infinite;
  }

  @keyframes trackio-spinner-rotate {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .logo-overlay {
      display: none;
    }

    .loading-spinner {
      animation: none;
      border-style: dashed;
    }
  }

  .loading-label {
    font-size: var(--text-xs, 12px);
    font-weight: 500;
    letter-spacing: 0.02em;
    color: var(--body-text-color-subdued, #6b7280);
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
</style>
