import { ClerkProvider, Show, SignInButton, UserButton } from "@clerk/nextjs";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "TeamSpace", template: "%s · TeamSpace" },
  description: "A private place for teammates to reconnect and share photos and videos.",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>
        {/* Fixed, non-secret routing lives here in code (reviewed, identical in every
            environment) rather than in environment variables. */}
        <ClerkProvider
          signInUrl="/sign-in"
          signUpUrl="/sign-up"
          signInFallbackRedirectUrl="/home"
          signUpFallbackRedirectUrl="/home"
          afterSignOutUrl="/"
        >
          <header className="site-header">
            <Link href="/" className="brand">
              TeamSpace
            </Link>
            <nav>
              <Suspense>
                <Show when="signed-out">
                  <SignInButton />
                </Show>
                <Show when="signed-in">
                  <Link href="/home">My schools</Link>
                  <UserButton />
                </Show>
              </Suspense>
            </nav>
          </header>
          <main className="container">{children}</main>
        </ClerkProvider>
      </body>
    </html>
  );
}
