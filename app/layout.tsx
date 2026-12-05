import type { Metadata } from "next";
import "@fontsource/geist/latin-400.css";
import "@fontsource/geist/latin-500.css";
import "@fontsource/geist/latin-600.css";
import "@fontsource/geist/latin-700.css";
import "@fontsource/geist-mono/latin-400.css";
import "./workbench.css";

export const metadata: Metadata = {
  title: "Agent Workbench",
  description: "Build, test, and evaluate agents for commerce workflows.",
  icons: { icon: "/mark.svg" },
};

export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body><a className="skip-link" href="#main">Skip to content</a>{children}</body>
    </html>
  );
}
