import { createRoot } from "react-dom/client";
import { App, PanelErrorBoundary } from "./App";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <PanelErrorBoundary>
    <App />
  </PanelErrorBoundary>,
);
