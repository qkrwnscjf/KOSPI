# k3d 가져오기용 로컬 이미지 (T-254, D-118). 원본과 같은 내용을 이 PC 플랫폼 하나로만 다시 저장한다.
# 이유: Docker containerd 저장소의 받아 온 이미지는 다른 플랫폼 조각이 없어 k3d image import가 실패한다.
# 빌드: docker build -t kospi-infra-timescaledb:2.19.3-pg14 k8s/images/timescaledb
FROM timescale/timescaledb:2.19.3-pg14
