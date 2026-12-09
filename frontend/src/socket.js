import { useEffect, useState } from "react";
import { io } from "socket.io-client";
import { API_URL } from "./config";

export const socket = io(API_URL);

// Real connection state for the header and the live log feed (they used to say "Connected"
// and "Live" unconditionally, even with the API down).
export function useSocketConnected() {
  const [connected, setConnected] = useState(socket.connected);
  useEffect(() => {
    const up = () => setConnected(true);
    const down = () => setConnected(false);
    socket.on("connect", up);
    socket.on("disconnect", down);
    socket.on("connect_error", down);
    return () => {
      socket.off("connect", up);
      socket.off("disconnect", down);
      socket.off("connect_error", down);
    };
  }, []);
  return connected;
}
