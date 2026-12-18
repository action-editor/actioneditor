/**
 * Resend's public surface: a transport for the app's own email. Core lists it in
 * lib/email/transports.ts and sends through lib/email/send.ts; the delivery webhook is in ./routes/.
 */
export { checkResendSetup, resendConfigured, resendEmailTransport, sendWithResend } from "./send";
