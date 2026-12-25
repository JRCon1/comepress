import { useEffect, useState } from "react";

/** Light or dark: the person's own choice, or the device's setting when they haven't made one. */
export type ThemeChoice = "system" | "light" | "dark";

/** The one thing ComePress keeps between visits, and only once someone picks a theme. */
const KEY = "comepress-theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

/** Runs in <head> before anything is drawn, so a dark page never flashes white first. */
export const THEME_SCRIPT = `try{var c=localStorage.getItem("${KEY}");document.documentElement.classList.toggle("dark",c==="dark"||(c!=="light"&&matchMedia("${DARK_QUERY}").matches))}catch(e){}`;

function storedTheme(): ThemeChoice {
  try {
    const choice = localStorage.getItem(KEY);
    return choice === "light" || choice === "dark" ? choice : "system";
  } catch {
    return "system";
  }
}

function saveTheme(choice: ThemeChoice) {
  try {
    if (choice === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // Storage can be blocked; the theme then lasts until the page is closed.
  }
}

/** The theme choice and whether the page is dark, kept in step with the device setting. */
export function useTheme() {
  const [choice, setChoice] = useState<ThemeChoice>("system");
  const [systemDark, setSystemDark] = useState(false);
  // The server can't know the choice, so nothing is applied until it has been read here;
  // until then the class THEME_SCRIPT set stays as it is.
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const query = matchMedia(DARK_QUERY);
    setChoice(storedTheme());
    setSystemDark(query.matches);
    setReady(true);
    const follow = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    query.addEventListener("change", follow);
    return () => query.removeEventListener("change", follow);
  }, []);

  const isDark = choice === "dark" || (choice === "system" && systemDark);
  useEffect(() => {
    if (ready) document.documentElement.classList.toggle("dark", isDark);
  }, [ready, isDark]);

  const setTheme = (next: ThemeChoice) => {
    setChoice(next);
    saveTheme(next);
  };
  return { choice, isDark, ready, setTheme };
}
