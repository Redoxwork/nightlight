import json, sys, soundfile as sf, numpy as np
from kokoro_onnx import Kokoro
k = Kokoro("/home/claude/video/tts/kokoro-v1.0.onnx", "/home/claude/video/tts/voices-v1.0.bin")
LINE_GAP, SCENE_TAIL = 0.42, 0.25
def trim(a, sr):
    thr = 0.01*np.max(np.abs(a)); idx = np.where(np.abs(a) > thr)[0]
    s=max(idx[0]-int(0.02*sr),0); e=min(idx[-1]+int(0.08*sr),len(a)); return a[s:e]
script=json.load(open("script.json")); only=set(sys.argv[1:])
timing=json.load(open("timing3.json")) if only else {}
for sc in script:
    if only and sc["id"] not in only: continue
    out=[]; t=0.0; lines=[]; sr=24000
    for say, cap in zip(sc["say"], sc["cap"]):
        a, sr = k.create(say, voice="am_michael", speed=1.0, lang="en-us"); a=trim(a,sr)
        lines.append({"start":round(t,2),"end":round(t+len(a)/sr,2),"text":cap})
        out += [a, np.zeros(int(sr*LINE_GAP),dtype=np.float32)]; t += len(a)/sr+LINE_GAP
    out.append(np.zeros(int(sr*SCENE_TAIL),dtype=np.float32)); t+=SCENE_TAIL
    sf.write(f"{sc['id']}.wav", np.concatenate(out).astype(np.float32), sr)
    timing[sc["id"]]={"dur":round(t,2),"lines":lines}; print(sc["id"], round(t,1))
json.dump(timing, open("timing3.json","w"), indent=1)
