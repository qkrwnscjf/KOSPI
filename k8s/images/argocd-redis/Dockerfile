# k3d 가져오기용 로컬 이미지 (T-256, D-119). ArgoCD 캐시용 redis, 원본과 같은 내용을 이 PC 플랫폼 하나로만 다시 저장한다.
# 태그는 k8s/argocd/install.yaml에 고정된 값과 같아야 한다
# 빌드: docker build -t kospi-infra-argocd-redis:8.10.1-alpine k8s/images/argocd-redis
FROM public.ecr.aws/docker/library/redis:8.10.1-alpine
