import Link from "next/link";

export default function Landing() {
  return (
    <section>
      <h1>Welcome to TeamSpace</h1>
      <p>
        A private place for teammates to find each other again and share the photos and videos from
        their playing days. Starting with Hastings College football.
      </p>
      <p className="muted">
        Membership is by invitation or approval. Content is only visible to members of the same
        school.
      </p>
      <p>
        <Link href="/home">Go to my schools →</Link>
      </p>
    </section>
  );
}
