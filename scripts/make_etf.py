"""nasdaqtraded.txt(나스닥 공식 종목 디렉터리)에서 ETF·테스트 종목 목록을 뽑아 etf.json으로 저장."""
import json, sys, datetime
src, dst = sys.argv[1], sys.argv[2]
etf, test = set(), set()
with open(src, encoding="latin-1") as f:
    head = f.readline().rstrip("\n").split("|")
    i_sym, i_etf, i_test = head.index("Symbol"), head.index("ETF"), head.index("Test Issue")
    for line in f:
        c = line.rstrip("\n").split("|")
        if len(c) < len(head) or line.startswith("File Creation"):
            continue
        s = c[i_sym].strip()
        if c[i_etf] == "Y": etf.add(s)
        if c[i_test] == "Y": test.add(s)
if len(etf) < 1000:
    sys.exit(f"ETF 수가 너무 적습니다({len(etf)}) — 원본 형식 확인 필요")
json.dump({"updated": datetime.date.today().isoformat(), "etf": sorted(etf), "test": sorted(test)},
          open(dst, "w"), separators=(",", ":"))
print(f"ETF {len(etf)} / test {len(test)}")
