import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const STARS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

async function googleToken() {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_AGENCY_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("No se pudo renovar el token de Google");
  return j.access_token;
}

export const maxDuration = 60;

async function redactarRespuesta(loc, stars, comment) {
  const body = JSON.stringify({
      systemInstruction: {
        parts: [{ text: `Respondes reseñas de Google en nombre de ${loc.doctor_name} (${loc.specialty}). Tono: ${loc.tone}. Español de México, 2 a 3 frases, sin emojis. Nunca confirmes que la persona fue paciente ni menciones datos de salud. Si es una queja, agradece e invita a contactar por privado. Responde solo con el texto de la respuesta.` }],
      },
      contents: [{ role: "user", parts: [{ text: `${stars} estrellas. Reseña: ${comment || "(sin texto)"}` }] }],
      generationConfig: { maxOutputTokens: 800, temperature: 0.7, thinkingConfig: { thinkingBudget: 0 } },
  });
  const modelos = [process.env.GEMINI_MODEL || "gemini-2.5-flash", "gemini-2.5-flash-lite"];
  for (const model of modelos) {
    for (let intento = 0; intento < 2; intento++) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
        body,
      });
      const j = await r.json();
      const texto = j.candidates?.[0]?.content?.parts?.filter((p) => !p.thought).map((p) => p.text).join("").trim();
      const valido = texto && texto.length >= 20 && texto.length <= 600 && !/[*#]/.test(texto) && (texto.match(/\n/g) || []).length <= 2 && /^[A-ZÁÉÍÓÚÑ¡¿"]/.test(texto);
      if (r.ok && valido) return texto;
      if (r.ok && texto) console.error("GEMINI_INVALIDO", model, texto.slice(0, 200));
      console.error("GEMINI_FAIL", model, r.status, JSON.stringify(j).slice(0, 500));
      await new Promise((res) => setTimeout(res, 1500));
    }
  }
  return null;
}

export async function GET(request) {
  if (!process.env.CRON_SECRET || request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "no autorizado" }, { status: 401 });
  }

  const resumen = { revisadas: 0, publicadas: 0, borradores: 0, errores: 0 };

  try {
    const token = await googleToken();
    const h = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const { data: locs } = await supabaseAdmin.from("gbp_locations").select("*").eq("active", true);

    for (const loc of locs || []) {
      const base = `https://mybusiness.googleapis.com/v4/${loc.account_id}/${loc.location_id}/reviews`;
      const res = await fetch(`${base}?pageSize=20`, { headers: h });
      if (!res.ok) { resumen.errores++; continue; }
      const { reviews = [] } = await res.json();

      for (const rv of reviews) {
        if (resumen.revisadas >= 8) break;
        if (rv.reviewReply) continue;
        const { data: seen } = await supabaseAdmin
          .from("gbp_reviews").select("review_id,status").eq("review_id", rv.reviewId).maybeSingle();
        if (seen && seen.status !== "error") continue;
        if (seen) await supabaseAdmin.from("gbp_reviews").delete().eq("review_id", rv.reviewId);
        resumen.revisadas++;

        const stars = STARS[rv.starRating] || 0;
        const reply = await redactarRespuesta(loc, stars, rv.comment);
        let status = "needs_approval";

        if (!reply) {
          status = "error";
        } else if (stars >= loc.auto_publish_min_stars) {
          const put = await fetch(`${base}/${rv.reviewId}/reply`, {
            method: "PUT", headers: h, body: JSON.stringify({ comment: reply }),
          });
          status = put.ok ? "published" : "error";
        }

        if (status === "published") resumen.publicadas++;
        else if (status === "needs_approval") resumen.borradores++;
        else resumen.errores++;

        await supabaseAdmin.from("gbp_reviews").insert({
          review_id: rv.reviewId, location_uuid: loc.id, stars,
          reviewer: rv.reviewer?.displayName, comment: rv.comment,
          review_created_at: rv.createTime, reply_draft: reply, status,
          published_at: status === "published" ? new Date().toISOString() : null,
        });
      }
    }
  } catch (e) {
    return NextResponse.json({ error: e.message, resumen }, { status: 500 });
  }

  return NextResponse.json({ ok: true, resumen });
}
