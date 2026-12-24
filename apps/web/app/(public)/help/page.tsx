import { redirect } from 'next/navigation';

/**
 * Where every "Help" link leads (design 7.3). Until the help pages are there (M2.27), help is a
 * person: the contact page says how to reach one.
 */
export default function HelpPage(): never {
  redirect('/contact');
}
