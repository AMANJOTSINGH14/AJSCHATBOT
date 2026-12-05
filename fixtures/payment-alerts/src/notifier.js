// Sends alerts. In production this posts to a pager/chat service.
export function createNotifier() {
  const sent = [];
  return {
    sent,
    async send(message) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      sent.push(message);
    },
  };
}
