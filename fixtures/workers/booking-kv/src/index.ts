import { claimSlot } from "./booking";

export interface Env {
  BOOKINGS: KVNamespace;
  API_TOKEN: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.headers.get("x-api-token") !== env.API_TOKEN) {
      return new Response("unauthorized", { status: 401 });
    }
    const url = new URL(request.url);
    const slot = url.searchParams.get("slot");
    const user = url.searchParams.get("user");
    if (request.method !== "POST" || !slot || !user) {
      return new Response("bad request", { status: 400 });
    }
    const booked = await claimSlot(env, slot, user);
    return new Response(booked ? "booked" : "taken", { status: booked ? 201 : 409 });
  },
};
