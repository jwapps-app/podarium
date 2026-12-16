import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";

type Theme = "amber" | "paper";
type Preferences = { theme: Theme; featured?: boolean };

const key = "podarium.appearance";
const defaults: Preferences = { theme: "amber" };

function readAppearance(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    return {
      theme: saved?.theme === "paper" ? "paper" : "amber",
      featured: typeof saved?.featured === "boolean" ? saved.featured : undefined,
    };
  } catch {
    return defaults;
  }
}

const Appearance = createContext({
  ...defaults,
  featured: false,
  update: (_changes: Partial<Preferences>) => {},
});

export const useAppearance = () => useContext(Appearance);

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefs] = useState(readAppearance);
  const { theme, featured = theme === "paper" } = prefs;

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    const color = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
    if (color) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
    try {
      localStorage.setItem(key, JSON.stringify(prefs));
    } catch {
      // Browsers can deny storage. The preference still works for this session.
    }
  }, [prefs, theme]);

  function update(changes: Partial<Preferences>) {
    setPrefs((previous) => ({ ...previous, ...changes }));
  }

  return <Appearance.Provider value={{ theme, featured, update }}>{children}</Appearance.Provider>;
}
