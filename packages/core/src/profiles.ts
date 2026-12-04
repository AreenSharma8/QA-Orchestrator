/** Browser window sizes a workspace can run with. */
export interface Profile { name: string; width: number; height: number; mobile: boolean }
export const PROFILES: Profile[] = [
  { name: "desktop", width: 1440, height: 900, mobile: false },
  { name: "laptop", width: 1280, height: 800, mobile: false },
  { name: "tablet", width: 768, height: 1024, mobile: true },
  { name: "mobile", width: 390, height: 844, mobile: true },
];
