import { useCallback, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { toast } from 'react-toastify';
import { epicClinicianService, epicErrorMessage } from '../../services/epicClinicianService';

/**
 * Starts provider sign-in to Epic (Hyperspace) in the same tab (the ClearCare+ login lives in sessionStorage,
 * which is per tab) and returns to the current page afterwards. Only called from a user click.
 */
export function useEpicSignIn() {
  const location = useLocation();
  const [starting, setStarting] = useState(false);

  const startSignIn = useCallback(
    async (returnTo: string = location.pathname) => {
      setStarting(true);
      try {
        const url = await epicClinicianService.getAuthorizeUrl(returnTo);
        window.location.assign(url);
      } catch (err) {
        setStarting(false);
        toast.error(epicErrorMessage(err, 'Could not start Epic sign-in.'));
      }
    },
    [location.pathname],
  );

  return { startSignIn, starting };
}
