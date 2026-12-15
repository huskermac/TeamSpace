import { notFound } from "next/navigation";
import { InvitationList } from "@/app/_components/invitation-list";
import { Notice } from "@/app/_components/notice";
import { SchoolNav } from "@/app/_components/school-nav";
import { requireUser } from "@/server/auth/session";
import { getSchoolAccess, listEras, listInvitations } from "@/server/data/enrollment";
import { InviteForm } from "./invite-form";

export const metadata = { title: "Invite a teammate" };

export default async function InvitePage(props: PageProps<"/s/[slug]/invite">) {
  const { slug } = await props.params;
  const { notice } = await props.searchParams;
  const user = await requireUser();
  const access = await getSchoolAccess(user.id, slug);
  if (!access) notFound();

  const [eras, mine] = await Promise.all([
    listEras(user.id, access.school.id),
    access.canInvite ? listInvitations(user.id, access.school.id, true) : Promise.resolve([]),
  ]);

  return (
    <section>
      <h1>Invite a teammate</h1>
      <SchoolNav access={access} />
      <Notice code={notice} />
      {access.canInvite ? (
        <>
          <p>
            Invite someone you played with to <strong>{access.school.name}</strong>. They will join
            as a member as soon as they accept, with no further approval.
          </p>
          <InviteForm slug={slug} schoolName={access.school.name} eras={eras} />
          <div className="card">
            <h2>Invitations you sent</h2>
            <InvitationList
              rows={mine}
              slug={slug}
              page="invite"
              showSender={false}
              eraNames={new Map(eras.map((e) => [e.id, e.name]))}
            />
          </div>
        </>
      ) : (
        <div className="card">
          In this school only moderators and admins send invitations. Ask one of them to invite your
          teammate, or have your teammate request to join.
        </div>
      )}
    </section>
  );
}
