import { SHELL_URL, TITLE } from "./data";
import "./pack.scss";

export default function PackView() {
  return (
    <iframe
      className="gp-frame"
      title={TITLE}
      src={SHELL_URL}
      allow="autoplay"
    />
  );
}
