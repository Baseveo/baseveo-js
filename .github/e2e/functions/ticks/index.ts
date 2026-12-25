// Two parts, far enough apart to tell a stream from an answer kept until its end.
export default (): Response => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode('data: 1\n\n'));
      await new Promise((resolve) => setTimeout(resolve, 1000));
      controller.enqueue(encoder.encode('data: 2\n\n'));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
};
