import json, numpy as np, soundfile as sf
SR=44100
T=json.load(open("vo/timing3.json")); order=["s1","s2","s3","s4","s5","s6","s7","s8"]
starts=np.cumsum([0]+[T[s]["dur"] for s in order]); total=starts[-1]
n=int(total*SR); t=np.arange(n)/SR
def note(f): return 440*2**((f-69)/12)
# chord progression: Am9, Fmaj7, Cmaj7, G6 (midi), 4 bars of 4.2s
chords=[[57,60,64,67,71],[53,57,60,64,69],[48,55,59,64,67],[55,59,62,64,71]]
CH=4.2
pad=np.zeros(n)
for i in range(int(total/CH)+1):
    c=chords[i%4]; s0=int(i*CH*SR); s1=min(n,int((i+1)*CH*SR+1.5*SR))
    if s0>=n: break
    tt=np.arange(s1-s0)/SR; env=np.minimum(1,tt/1.2)*np.exp(-np.maximum(0,tt-CH)/0.8)
    for m in c:
        f=note(m-12)
        pad[s0:s1]+=env*(np.sin(2*np.pi*f*tt)+0.5*np.sin(2*np.pi*f*1.003*tt)+0.25*np.sin(2*np.pi*2*f*tt))/len(c)
# soft plucks: arpeggio 8ths at 76 bpm
step=60/76/2; arp=np.zeros(n)
for k in range(int(total/step)):
    c=chords[int(k*step/CH)%4]; m=c[[0,2,4,3,1,2,4,2][k%8]]+12
    s0=int(k*step*SR); L=int(1.6*SR); s1=min(n,s0+L); tt=np.arange(s1-s0)/SR
    arp[s0:s1]+=0.22*np.sin(2*np.pi*note(m)*tt)*np.exp(-tt/0.45)*(0.6+0.4*np.sin(k))
sub=0.25*np.sin(2*np.pi*note(45)*t)*(0.5+0.5*np.sin(2*np.pi*t/8.4))
mus=pad*0.55+arp*0.5+sub*0.4
# gentle lowpass via moving average
k=np.ones(9)/9; mus=np.convolve(mus,k,mode="same")
# fade in/out
mus*=np.minimum(1,t/3)*np.minimum(1,(total-t)/3)
# keep the music quieter during the middle, full at intro/outro
# sfx
sfx=np.zeros(n); rng=np.random.default_rng(3)
def whoosh(at,dur=0.7,g=0.35):
    s0=int(at*SR); L=int(dur*SR); s1=min(n,s0+L); x=rng.standard_normal(s1-s0)
    tt=np.arange(s1-s0)/L; env=np.sin(np.pi*tt)**2
    x=np.convolve(x,np.ones(30)/30,mode="same"); sfx[s0:s1]+=g*x*env
for s in starts[1:-1]: whoosh(s-0.35)
# kill thud + glitch in s6
s6=starts[order.index("s6")]; kill=s6+T["s6"]["lines"][1]["start"]+1.4
s0=int(kill*SR); L=int(0.9*SR); tt=np.arange(L)/SR
sfx[s0:s0+L]+=0.9*np.sin(2*np.pi*55*tt*np.exp(-tt*2))*np.exp(-tt*5)
g0=int((kill+0.02)*SR); sfx[g0:g0+int(0.12*SR)]+=0.25*rng.standard_normal(int(0.12*SR))
# soft chime at restart and at "D to A"
def chime(at,f=880,g=0.25):
    s0=int(at*SR); L=int(1.5*SR); tt=np.arange(L)/SR
    sfx[s0:s0+L]+=g*(np.sin(2*np.pi*f*tt)+0.5*np.sin(2*np.pi*f*1.5*tt))*np.exp(-tt*3)
chime(s6+T["s6"]["lines"][2]["start"]+0.6)
s7=starts[order.index("s7")]; chime(s7+T["s7"]["lines"][1]["start"],1046)
s2=starts[order.index("s2")]; sfx[int((s2+T["s2"]["lines"][4]["start"])*SR):][:int(0.9*SR)]+=0.7*np.sin(2*np.pi*70*tt)*np.exp(-tt*5)
mus=mus/np.max(np.abs(mus))*0.5
sf.write("music.wav", np.stack([mus,mus],1).astype(np.float32), SR)
sf.write("sfx.wav", np.stack([sfx,sfx],1).astype(np.float32)*0.6, SR)
print("total", round(total,2))
