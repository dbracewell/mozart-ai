// The theme toggle (auto, light, dark), shared by the dashboard and the portfolio page.
// `?theme=light|dark` in the URL wins, for screenshots.
import { useEffect, useState } from "preact/hooks";
import { html } from "./ui.ts";

type Theme = "light" | "dark" | "auto";

function applyTheme(t: Theme): void {
  if (t === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
}

export function ThemeToggle() {
  const fromUrl = new URLSearchParams(location.search).get("theme") as Theme | null;
  const [t, setT] = useState<Theme>(
    fromUrl ?? (localStorage.getItem("mozart-theme") as Theme | null) ?? "auto",
  );
  useEffect(() => {
    applyTheme(t);
    localStorage.setItem("mozart-theme", t);
  }, [t]);
  const next: Record<Theme, Theme> = { auto: "light", light: "dark", dark: "auto" };
  return html`<button class="btn ghost small" title="Theme" onClick=${() => setT(next[t])}>
    ${{ auto: "◐ Auto", light: "☀ Light", dark: "☾ Dark" }[t]}
  </button>`;
}
