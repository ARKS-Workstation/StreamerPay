import { MAX_ACTIVE_DEVICES } from '@sp/config';
import { ACTIVATE_PATH } from '@sp/domain';

import styles from './library.module.css';

/** From the download to playing (Buyer Terms 10.1 to 10.3), as short as it goes. */
export function ActivationSteps() {
  return (
    <ol className={`t-body ${styles.steps}`}>
      <li>Open what you downloaded, and start the game. It shows a code of 8 letters.</li>
      <li>
        Type the code on <a href={ACTIVATE_PATH}>the activation page</a>, here or on your phone.
      </li>
      <li>
        Approve the device, and play. You can have it on {MAX_ACTIVE_DEVICES} devices at a time.
      </li>
    </ol>
  );
}
