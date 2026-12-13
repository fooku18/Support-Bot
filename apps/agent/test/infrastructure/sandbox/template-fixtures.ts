/** Synthetic sandbox manifests shaped like the deployment's. */
export const POD_YAML = `# Synthetic sandbox pod template.
apiVersion: v1
kind: Pod
metadata:
  generateName: sandbox-
  labels:
    support-agent/sandbox: "true"
    app.kubernetes.io/name: sandbox
spec:
  runtimeClassName: gvisor
  restartPolicy: Never
  activeDeadlineSeconds: 14400
  automountServiceAccountToken: false
  containers:
    - name: sandbox
      image: placeholder.example.com/sandbox:replace
      env:
        - name: HTTPS_PROXY
          value: http://egress.example.com:3128
        - name: SANDBOX_TOKEN
          value: from-the-template
      securityContext:
        capabilities:
          add: [SYS_ADMIN, NET_ADMIN]
      resources:
        requests: {cpu: "2", memory: 4Gi}
        limits: {cpu: "8", memory: 12Gi}
      volumeMounts:
        - name: workspace
          mountPath: /workspace
  volumes:
    - name: workspace
      persistentVolumeClaim:
        claimName: replaced
    - name: docker-config
      secret:
        secretName: sandbox-docker-config
`;

export const PVC_YAML = `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  generateName: sandbox-ws-
  labels:
    support-agent/sandbox: "true"
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: standard-example
  resources:
    requests:
      storage: 20Gi
`;
