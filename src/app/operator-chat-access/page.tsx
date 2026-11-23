export const dynamic = "force-dynamic";
export const revalidate = 0;

export default function OperatorChatAccessPage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6 py-12 text-zinc-100">
      <h1 className="text-xl font-semibold">Operator assistant access</h1>
      <p className="mt-3 text-sm text-zinc-400">Enter the operator access credential to unlock the assistant temporarily.</p>
      <form action="/api/operator-chat-access" method="post" className="mt-6 space-y-4">
        <label htmlFor="operator-secret" className="block text-sm">Operator access credential</label>
        <input
          id="operator-secret"
          name="secret"
          type="password"
          autoComplete="current-password"
          required
          minLength={43}
          maxLength={43}
          pattern="[A-Za-z0-9_-]{43}"
          className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2"
        />
        <button type="submit" className="rounded-lg bg-cyan-700 px-4 py-2 font-medium hover:bg-cyan-600">
          Continue
        </button>
      </form>
    </main>
  );
}
