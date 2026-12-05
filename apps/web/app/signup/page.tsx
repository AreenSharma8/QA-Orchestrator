"use client";
import { AuthPage } from "@/components/auth";

/** Sign up: the same glass header, hero and form as the home page, with "Sign up" selected. */
export default function SignupPage() { return <AuthPage initial="signup" mode="signup" />; }
