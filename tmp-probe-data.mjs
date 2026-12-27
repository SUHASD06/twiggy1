import fs from "node:fs";

const needles = ["Bengaluru", "Bangalore", "Mumbai", "Hyderabad"];
const s = fs.createReadStream("data/data.json", { highWaterMark: 1024 * 1024 });
let offset = 0;
let carry = "";
const found = new Set();

s.on("data", (chunk) => {
  const text = carry + chunk.toString("utf8");
  for (const needle of needles) {
    if (found.has(needle)) continue;
    const i = text.indexOf(`"${needle}"`);
    if (i >= 0) {
      found.add(needle);
      const abs = offset - carry.length + i;
      console.log("\nFOUND", needle, "at", abs);
      console.log(text.slice(i, i + 420));
    }
  }
  carry = text.slice(-64);
  offset += chunk.length;
  if (found.size === needles.length) s.destroy();
});
s.on("close", () => console.log("\nscanned", offset));
