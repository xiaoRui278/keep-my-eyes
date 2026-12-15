import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { useAppStore } from "./store";
import "./styles.css";

// dev 调试钩子（不进生产构建）
if (import.meta.env.DEV) {
  (window as any).__store = useAppStore;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
