import { google } from "googleapis";

export function getOAuthClient({ clientId, clientSecret, redirectUri }) {
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

export function setCredentials(oauth2Client, tokens) {
  oauth2Client.setCredentials(tokens);
  return oauth2Client;
}

export async function refreshIfNeeded(oauth2Client) {
  const creds = oauth2Client.credentials;
  const now = Date.now();
  if (!creds || !creds.expiry_date || creds.expiry_date - now < 60_000) {
    const res = await oauth2Client.refreshAccessToken();
    oauth2Client.setCredentials(res.credentials);
    return res.credentials;
  }
  return creds;
}

export function youtubeClient(auth) {
  return google.youtube({ version: "v3", auth });
}
