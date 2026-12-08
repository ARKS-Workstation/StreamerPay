'use client';

import { Banner } from '@sp/ui/components';

/**
 * Until a founder has two passkeys (plan 3.9), every console page asks for another: losing the
 * only one would lock them out until another owner sends a recovery link.
 */
export function PasskeyNotice({ count }: { count: number }) {
  return (
    <div data-passkey-notice="">
      <Banner
        level="warning"
        message={
          count === 0
            ? 'You have no passkey yet. Add one, then a second on another device, so losing one never locks you out.'
            : 'You have one passkey. Add a second on another device, so losing one never locks you out.'
        }
        link={{ href: '/console/account?add', label: 'Add a passkey' }}
      />
    </div>
  );
}
