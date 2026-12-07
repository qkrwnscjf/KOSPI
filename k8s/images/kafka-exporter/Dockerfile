# k3d 가져오기용 로컬 이미지 (T-255, D-118). 원본과 같은 내용을 이 PC 플랫폼 하나로만 다시 저장한다.
# 이유: Docker containerd 저장소의 받아 온 이미지는 다른 플랫폼 조각이 없어 k3d image import가 실패한다.
# 빌드: docker build -t kospi-infra-kafka-exporter:v1.9.0 k8s/images/kafka-exporter
FROM danielqsj/kafka-exporter:v1.9.0
