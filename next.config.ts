import type { NextConfig } from "next";

const config: NextConfig = {
  turbopack: { root: process.cwd() },
  output: "standalone",
  devIndicators: false,
  serverExternalPackages: ["pg", "@langchain/langgraph-checkpoint-postgres"],
};

export default config;
