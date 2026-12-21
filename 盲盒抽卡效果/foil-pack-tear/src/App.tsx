import { useEffect } from "react";
import PackView from "./pack/PackView";
import { PAGE_BG, TITLE } from "./pack/data";

export default function App() {
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    html.style.height = "100%";
    body.style.height = "100%";
    html.style.background = PAGE_BG;
    body.style.background = PAGE_BG;
    document.title = TITLE;
    window.scrollTo(0, 0);
  }, []);

  return <PackView />;
}
