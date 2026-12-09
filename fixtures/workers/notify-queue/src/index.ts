export interface Env {
  NOTIFY_QUEUE: Queue<Notice>;
  WEBHOOK_URL: string;
  API_TOKEN: string;
}

interface Notice {
  bookingId: string;
  email: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const notice = (await request.json()) as Notice;
    await env.NOTIFY_QUEUE.send(notice);
    return new Response("queued", { status: 202 });
  },

  // Sends one confirmation per message. Messages are not acked one by one and nothing records what was already sent.
  async queue(batch: MessageBatch<Notice>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      await fetch(env.WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-token": env.API_TOKEN },
        body: JSON.stringify(message.body),
      });
    }
  },
};
