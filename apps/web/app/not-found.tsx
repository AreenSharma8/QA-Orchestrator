import { NotFoundPage } from "@/components/notfound";

/** Any address the app does not have. */
export default function NotFound() {
  return <NotFoundPage title="This page doesn't exist" detail="The address may be mistyped, or the page was moved. Everything else still works." />;
}
