import { auth } from "@/lib/auth";

function handler(request: Request) {
  const instance = auth();
  return instance
    ? instance.handler(request)
    : Response.json({ error: "GitHub sign-in is unavailable on this instance." }, { status: 503 });
}

export { handler as GET, handler as POST };
