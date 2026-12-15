/**
 * Runs before every request (Next.js 16 "proxy", formerly "middleware").
 * Clerk reads the session here. Everything except the public routes below
 * requires a signed-in user; anyone else is sent to the sign-in page.
 *
 * Being signed in is only the first gate. Membership of a specific school is
 * checked again in server code and enforced by Row-Level Security in Postgres.
 */
import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";

// Invitation links are public so the invitee can see who invited them before
// signing in; accepting still requires sign-in (checked in the action).
const isPublic = createRouteMatcher(["/", "/sign-in(.*)", "/sign-up(.*)", "/invite/(.*)"]);

export default clerkMiddleware(
  async (auth, req) => {
    if (!isPublic(req)) await auth.protect();
  },
  // Where to send signed-out visitors. Kept in code, not environment variables.
  { signInUrl: "/sign-in", signUpUrl: "/sign-up" },
);

export const config = {
  matcher: [
    // Skip Next.js internals, static files, the health check and incoming
    // webhooks. The last two must work even if Clerk is unreachable.
    "/((?!_next|api/health|api/webhooks/|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for other API routes.
    "/(api(?!/health|/webhooks/)|trpc)(.*)",
  ],
};
