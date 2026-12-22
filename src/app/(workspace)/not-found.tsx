import Link from "next/link";
import { Header } from "@/components/dashboard/components";
export default function NotFound() {
  return <><Header title="Record not found" /><div className="panel"><div className="empty-state"><p>This page or record is not available. <Link href="/inbox">Back to research inbox</Link></p></div></div></>;
}
