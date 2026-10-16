export const INBOX_INSIDERS_VALIDATION_NOTICE =
  "Your Inbox Insiders key has been saved locally. We won't test this key automatically yet because the provider has not confirmed that the available check is free. Nothing was checked, reserved, ordered, or purchased.";

export function inboxInsidersValidationIsAvailable(): false {
  return false;
}
