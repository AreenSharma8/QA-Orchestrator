"use client";
import { AuthPage } from "@/components/auth";

/** Sign in: the same glass header, hero and form as the home page, with "Sign in" selected. */
export default function LoginPage() { return <AuthPage initial="login" mode="login" />; }
