import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router";
import App from "./App";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {/* v7 would wrap location updates in React.startTransition. Keep v6's
        direct updates: RevealFlow closes on a location change, and
        IssueCredentialsModal's Back guard expects the router to settle at once. */}
    <BrowserRouter useTransitions={false}>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
);
