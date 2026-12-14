// The story happens at breakfast: "while you were away" means overnight. Rather than fake
// any clock, the recording runs in a whole-hour time zone where it is about 8:50 AM now.
// Every timestamp stays real; only the zone they are shown in changes.
export function morningZone(targetHour = 8.85, at = Date.now()) {
  const utc = new Date(at).getUTCHours() + new Date(at).getUTCMinutes() / 60;
  let offset = Math.round(targetHour - utc);
  if (offset > 14) offset -= 24;
  if (offset < -12) offset += 24;
  // Etc/GMT names have the sign reversed: UTC+5 is Etc/GMT-5.
  return offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
}
