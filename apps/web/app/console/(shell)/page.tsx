import { redirect } from 'next/navigation';

/** The console opens on the founder queue (plan 14.2). */
export default function ConsoleHome(): never {
  redirect('/console/queue');
}
