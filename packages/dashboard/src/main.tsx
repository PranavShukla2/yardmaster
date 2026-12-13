import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

const root = document.getElementById("root");
if (!root) throw new Error("index.html is missing its #root element.");
createRoot(root).render(
  <StrictMode>
    <h1>Yardmaster</h1>
  </StrictMode>,
);
