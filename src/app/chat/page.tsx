"use client";

import { useEffect, useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { Plus, Globe, Mic, ArrowUp } from "lucide-react";

export default function ChatPage() {
  const [user, setUser] = useState<any>(null);
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<{ role: string; content: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const router = useRouter();
  const supabase = createClient();
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    async function init() {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        router.push("/login");
        return;
      }

      const { data: profile } = await supabase
        .from("profiles")
        .select("status, role, full_name")
        .eq("id", user.id)
        .single();

      if (!profile || profile.status !== "approved") {
        router.push("/under-review");
        return;
      }

      setUser({ ...user, ...profile });
    }
    init();
  }, [router, supabase]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  async function handleSend() {
    if (!input.trim() || loading) return;

    const userMessage = input.trim();
    setInput("");
    setMessages((prev) => [...prev, { role: "user", content: userMessage }]);
    setLoading(true);

    // Temporary placeholder reply (Claude integration next)
    setTimeout(() => {
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: "Sarah AI is almost ready. Claude integration + full features are coming in the next update.",
        },
      ]);
      setLoading(false);
    }, 1000);
  }

  if (!user) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <div className="text-gray-500">Loading...</div>
      </main>
    );
  }

  return (
    <main className="min-h-screen flex flex-col">
      {/* Header */}
      <header className="flex items-center justify-between px-6 py-4">
        <h1 className="text-xl font-semibold text-gray-900">Sarah AI</h1>
        <div className="text-sm text-gray-500">{user.full_name || user.email}</div>
      </header>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto px-4 pb-32">
        <div className="max-w-2xl mx-auto space-y-6 pt-8">
          {messages.length === 0 && (
            <div className="text-center text-gray-400 mt-32">
              <p className="text-lg">Ask me anything...</p>
            </div>
          )}

          {messages.map((msg, i) => (
            <div
              key={i}
              className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}
            >
              <div
                className={`max-w-[80%] px-5 py-3 rounded-3xl ${
                  msg.role === "user"
                    ? "bg-gray-900 text-white"
                    : "glass text-gray-800"
                }`}
              >
                {msg.content}
              </div>
            </div>
          ))}

          {loading && (
            <div className="flex justify-start">
              <div className="glass px-5 py-3 rounded-3xl text-gray-500">
                Thinking...
              </div>
            </div>
          )}

          <div ref={bottomRef} />
        </div>
      </div>

      {/* Floating Input - Glassmorphism style from your design */}
      <div className="fixed bottom-0 left-0 right-0 pb-8 px-4">
        <div className="max-w-2xl mx-auto">
          <div className="glass-strong rounded-[28px] px-4 py-3 flex items-center gap-3 shadow-glass-lg">
            <button className="p-2 rounded-full hover:bg-white/40 transition text-gray-500">
              <Plus size={20} />
            </button>
            <button className="p-2 rounded-full hover:bg-white/40 transition text-gray-500">
              <Globe size={18} />
            </button>

            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleSend()}
              placeholder="Ask me anything..."
              className="flex-1 bg-transparent border-0 outline-none text-gray-800 placeholder:text-gray-400 text-[15px]"
            />

            <button className="p-2 rounded-full hover:bg-white/40 transition text-gray-500">
              <Mic size={18} />
            </button>

            <button
              onClick={handleSend}
              disabled={!input.trim() || loading}
              className="p-2.5 rounded-full bg-gray-900 text-white hover:bg-gray-800 transition disabled:opacity-40"
            >
              <ArrowUp size={18} />
            </button>
          </div>
        </div>
      </div>
    </main>
  );
}
