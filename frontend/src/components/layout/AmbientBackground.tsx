// 배경 (docs/Task_ORDER.md T-54 · T-69, D-35 · D-54 · D-106)
// 이전의 움직이는 blur 원 3개와 노이즈는 제거했다(흑백 디자인, GPU 부담 감소).
// 2026-12-02 T-244 (D-106): 위쪽의 옅은 십자 격자를 없애고 라이트·다크 모두 단색(bg-page) 배경으로 했다.
// 그 위에 모드별 색의 정적인 네온 빛 번짐 한 장(index.css .ambient-glow, --glow-* 토큰)만 얹는다(움직이지 않음).
export function AmbientBackground() {
  return (
    <div aria-hidden className="fixed inset-0 -z-10 bg-page">
      <div className="ambient-glow absolute inset-0" />
    </div>
  )
}
