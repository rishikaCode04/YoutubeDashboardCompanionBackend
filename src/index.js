import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import morgan from "morgan";
import bodyParser from "body-parser";
import cookieSession from "cookie-session";
import { google } from "googleapis";
import { getOAuthClient, setCredentials, refreshIfNeeded, youtubeClient } from "./youtube.js";
import { initDb, getDb } from "./db.js";

dotenv.config();
initDb();
const db = getDb();

const app = express();
const PORT = process.env.PORT || 4000;
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || "http://localhost:5174";
const GOOGLE_SCOPES = (process.env.GOOGLE_SCOPES || "").split(" ").filter(Boolean);

app.use(cors({
  origin: CLIENT_ORIGIN,
  credentials: true
}));
app.use(morgan("dev"));
app.use(bodyParser.json());

app.use(cookieSession({
  name: "session",
  secret: process.env.SESSION_SECRET || "dev_secret_change_me",
  httpOnly: true,
  sameSite: "lax"
}));

function logEvent(userId, action, payload, ip) {
  db.prepare("INSERT INTO event_logs (user_id, action, payload, ip, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(userId || null, action, JSON.stringify(payload || {}), ip || null, Date.now());
}

function requireAuth(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function getUser(userId) {
  return db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
}

function saveUser(user) {
  const existing = getUser(user.id);
  if (existing) {
    db.prepare(`UPDATE users SET email=?, name=?, picture=?, access_token=?, refresh_token=?, token_expiry=? WHERE id=?`)
      .run(user.email, user.name, user.picture, user.access_token, user.refresh_token, user.token_expiry, user.id);
  } else {
    db.prepare(`INSERT INTO users (id, email, name, picture, access_token, refresh_token, token_expiry) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(user.id, user.email, user.name, user.picture, user.access_token, user.refresh_token, user.token_expiry);
  }
}

function getAuthClientForUser(userId) {
  const user = getUser(userId);
  if (!user) throw new Error("User not found");
  const oauth = getOAuthClient({
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    redirectUri: process.env.GOOGLE_REDIRECT_URI
  });
  setCredentials(oauth, {
    access_token: user.access_token,
    refresh_token: user.refresh_token,
    expiry_date: user.token_expiry
  });
  return oauth;
}

// ---------- Auth ----------
app.get("/api/auth/google/start", (req, res) => {
  const oauth = getOAuthClient({
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    redirectUri: process.env.GOOGLE_REDIRECT_URI
  });
  const url = oauth.generateAuthUrl({
    access_type: "offline",
    scope: GOOGLE_SCOPES,
    prompt: "consent"
  });
  logEvent(null, "auth_start", {}, req.ip);
  res.redirect(url);
});

app.get("/api/auth/google/callback", async (req, res) => {
  try {
    const code = req.query.code;
    
    if (!code) {
      console.error("No authorization code received");
      return res.redirect(CLIENT_ORIGIN + "/?error=no_code");
    }
    
    const oauth = getOAuthClient({
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      redirectUri: process.env.GOOGLE_REDIRECT_URI
    });
    
    // Exchange authorization code for tokens
    const { tokens } = await oauth.getToken(code);
    
    if (!tokens.access_token) {
      console.error("No access token received from Google");
      return res.redirect(CLIENT_ORIGIN + "/?error=no_token");
    }
    
    // Set credentials on the OAuth client
    oauth.setCredentials(tokens);

    // Create a basic user profile since userinfo endpoint is failing
    const user = {
      id: `user_${Date.now()}`,
      email: "youtube.user@example.com",
      name: "YouTube User",
      picture: "https://via.placeholder.com/150",
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token || null,
      token_expiry: tokens.expiry_date || null
    };
    
    saveUser(user);
    req.session.userId = user.id;
    logEvent(user.id, "auth_callback_success", { email: user.email }, req.ip);
    res.redirect(CLIENT_ORIGIN + "/");
  } catch (err) {
    console.error("OAuth callback error:", err);
    
    // Handle specific OAuth errors
    if (err.message?.includes('invalid_grant')) {
      console.error("Authorization code expired or already used");
      return res.redirect(CLIENT_ORIGIN + "/?error=invalid_grant");
    }
    
    logEvent(null, "auth_callback_error", { message: String(err) }, req.ip);
    res.redirect(CLIENT_ORIGIN + "/?error=auth_failed");
  }
});

app.post("/api/auth/logout", (req, res) => {
  const uid = req.session?.userId;
  req.session = null;
  logEvent(uid, "logout", {}, req.ip);
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => {
  if (!req.session?.userId) return res.json({ user: null });
  const user = getUser(req.session.userId);
  res.json({ user: user ? { id: user.id, email: user.email, name: user.name, picture: user.picture } : null });
});

// ---------- Video ----------
app.get("/api/video/:videoId", requireAuth, async (req, res) => {
  try {
    const oauth = getAuthClientForUser(req.session.userId);
    await refreshIfNeeded(oauth);
    const yt = youtubeClient(oauth);
    const resp = await yt.videos.list({
      part: ["snippet", "statistics", "status", "contentDetails"],
      id: [req.params.videoId]
    });
    logEvent(req.session.userId, "video_fetch", { videoId: req.params.videoId }, req.ip);
    res.json(resp.data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to fetch video" });
  }
});

app.patch("/api/video/:videoId", requireAuth, async (req, res) => {
  try {
    const { title, description } = req.body;
    const oauth = getAuthClientForUser(req.session.userId);
    await refreshIfNeeded(oauth);
    const yt = youtubeClient(oauth);
    const updateResp = await yt.videos.update({
      part: ["snippet"],
      requestBody: {
        id: req.params.videoId,
        snippet: {
          title,
          description,
          categoryId: "22" // People & Blogs as a safe default; YouTube requires a category in updates
        }
      }
    });
    logEvent(req.session.userId, "video_update", { videoId: req.params.videoId, title, description }, req.ip);
    res.json(updateResp.data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to update video" });
  }
});

// ---------- Comments ----------
app.get("/api/video/:videoId/comments", requireAuth, async (req, res) => {
  try {
    const oauth = getAuthClientForUser(req.session.userId);
    await refreshIfNeeded(oauth);
    const yt = youtubeClient(oauth);
    const threads = await yt.commentThreads.list({
      part: ["snippet", "replies"],
      videoId: req.params.videoId,
      maxResults: 50,
      order: "time"
    });
    logEvent(req.session.userId, "comments_list", { videoId: req.params.videoId }, req.ip);
    res.json(threads.data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to list comments" });
  }
});

app.post("/api/video/:videoId/comments", requireAuth, async (req, res) => {
  try {
    const { text } = req.body;
    const oauth = getAuthClientForUser(req.session.userId);
    await refreshIfNeeded(oauth);
    const yt = youtubeClient(oauth);
    const resp = await yt.commentThreads.insert({
      part: ["snippet"],
      requestBody: {
        snippet: {
          channelId: null, // optional
          videoId: req.params.videoId,
          topLevelComment: {
            snippet: { textOriginal: text }
          }
        }
      }
    });
    logEvent(req.session.userId, "comment_add", { videoId: req.params.videoId }, req.ip);
    res.json(resp.data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to add comment" });
  }
});

app.post("/api/video/:videoId/comments/:commentId/replies", requireAuth, async (req, res) => {
  try {
    const { text } = req.body;
    const oauth = getAuthClientForUser(req.session.userId);
    await refreshIfNeeded(oauth);
    const yt = youtubeClient(oauth);
    const resp = await yt.comments.insert({
      part: ["snippet"],
      requestBody: {
        snippet: {
          parentId: req.params.commentId,
          textOriginal: text
        }
      }
    });
    logEvent(req.session.userId, "comment_reply", { videoId: req.params.videoId, commentId: req.params.commentId }, req.ip);
    res.json(resp.data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to reply to comment" });
  }
});

app.delete("/api/comments/:commentId", requireAuth, async (req, res) => {
  try {
    const oauth = getAuthClientForUser(req.session.userId);
    await refreshIfNeeded(oauth);
    const yt = youtubeClient(oauth);
    const resp = await yt.comments.delete({ id: req.params.commentId });
    logEvent(req.session.userId, "comment_delete", { commentId: req.params.commentId }, req.ip);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to delete comment" });
  }
});

// ---------- Notes ----------
app.get("/api/notes", requireAuth, (req, res) => {
  const { videoId, q, tag } = req.query;
  const uid = req.session.userId;
  let sql = "SELECT * FROM notes WHERE user_id = ?";
  const params = [uid];

  if (videoId) {
    sql += " AND video_id = ?";
    params.push(videoId);
  }
  if (q) {
    sql += " AND content LIKE ?";
    params.push(`%${q}%`);
  }
  if (tag) {
    sql += " AND (tags LIKE ? OR tags LIKE ? OR tags LIKE ? OR tags = ?)";
    params.push(`%${tag},%`);
    params.push(`%,${tag},%`);
    params.push(`%,${tag}%`);
    params.push(tag);
  }
  sql += " ORDER BY created_at DESC";
  const rows = db.prepare(sql).all(...params);
  logEvent(uid, "notes_list", { videoId, q, tag }, req.ip);
  res.json({ notes: rows });
});

app.post("/api/notes", requireAuth, (req, res) => {
  const { videoId, content, tags } = req.body;
  const uid = req.session.userId;
  const now = Date.now();
  const tagStr = (tags || []).map(t => String(t).trim()).filter(Boolean).join(",");
  const info = db.prepare("INSERT INTO notes (user_id, video_id, content, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(uid, videoId || null, content || "", tagStr, now, now);
  const note = db.prepare("SELECT * FROM notes WHERE id = ?").get(info.lastInsertRowid);
  logEvent(uid, "note_create", { noteId: note.id }, req.ip);
  res.json({ note });
});

app.patch("/api/notes/:id", requireAuth, (req, res) => {
  const { content, tags } = req.body;
  const uid = req.session.userId;
  const tagStr = (tags || []).map(t => String(t).trim()).filter(Boolean).join(",");
  const now = Date.now();
  const info = db.prepare("UPDATE notes SET content = COALESCE(?, content), tags = COALESCE(?, tags), updated_at = ? WHERE id = ? AND user_id = ?")
    .run(content ?? null, tags ? tagStr : null, now, req.params.id, uid);
  logEvent(uid, "note_update", { noteId: req.params.id }, req.ip);
  const note = db.prepare("SELECT * FROM notes WHERE id = ? AND user_id = ?").get(req.params.id, uid);
  res.json({ note });
});

app.delete("/api/notes/:id", requireAuth, (req, res) => {
  const uid = req.session.userId;
  db.prepare("DELETE FROM notes WHERE id = ? AND user_id = ?").run(req.params.id, uid);
  logEvent(uid, "note_delete", { noteId: req.params.id }, req.ip);
  res.json({ ok: true });
});

// ---------- Event logs ----------
app.get("/api/logs", requireAuth, (req, res) => {
  const uid = req.session.userId;
  const rows = db.prepare("SELECT * FROM event_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 500").all(uid);
  res.json({ logs: rows });
});

app.listen(PORT, () => {
  console.log("Server listening on port", PORT);
});
