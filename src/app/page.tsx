import Link from "next/link";

export default function HomePage() {
  return (
    <main className="min-h-screen flex flex-col items-center justify-center p-6">
      <div className="glass-strong rounded-3xl p-10 max-w-md w-full text-center space-y-6">
        <h1 className="text-4xl font-semibold tracking-tight text-gray-900">
          Sarah AI
        </h1>
        <p className="text-gray-600">
          Your personal AI coding agent
        </p>

        <div className="flex flex-col gap-3 pt-4">
          <Link
            href="/login"
            className="w-full py-3 px-6 rounded-2xl bg-gray-900 text-white font-medium hover:bg-gray-800 transition"
          >
            Login
          </Link>
          <Link
            href="/signup"
            className="w-full py-3 px-6 rounded-2xl glass text-gray-800 font-medium hover:bg-white/70 transition"
          >
            Create Account
          </Link>
        </div>
      </div>
    </main>
  );
}
