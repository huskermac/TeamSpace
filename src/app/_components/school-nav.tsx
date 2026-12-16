import Link from "next/link";
import type { SchoolAccess } from "@/server/data/enrollment";

/** Links shown at the top of every page inside a school. */
export function SchoolNav({ access }: { access: SchoolAccess }) {
  const base = `/s/${access.school.slug}`;
  return (
    <nav className="subnav" aria-label="School">
      <Link href={`${base}/gallery`}>Gallery</Link>
      <Link href={`${base}/upload`}>Upload</Link>
      <Link href={base}>Members</Link>
      <Link href={`${base}/profile`}>My eras</Link>
      {access.canInvite && <Link href={`${base}/invite`}>Invite a teammate</Link>}
      {access.canModerate && <Link href={`${base}/manage`}>Manage</Link>}
    </nav>
  );
}
